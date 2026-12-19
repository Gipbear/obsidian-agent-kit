import type { ObsidianKitConfig } from "../config/schema.js";
import type { CanonicalSkillSpec } from "./types.js";

/** 卡片固定二级标题清单（与 src/core/cards.ts 的 CARD_HEADINGS 一致，共 6 个）。 */
const CARD_HEADINGS_RULE =
  "固定 6 个二级标题：`一句话结论`、`适用场景`、`做法 / 要点`、`边界与坑`、`来源与验证`、`相关`（`做法 / 要点` 是同一个标题，不要拆成两项；不增删、不改名、不加编号）。";

const CARD_RAW_MARKDOWN_RULE =
  "传 `rawMarkdown` 时需带 YAML frontmatter（必填 `tldr`，45 字以内；可选 `kind`、`stack`、`tags`）与一级标题 `# 标题`。";

function renderPhraseList(phrases: readonly string[] | undefined): string {
  return (phrases ?? [])
    .filter((phrase) => phrase.length > 0)
    .map((phrase) => `「${phrase}」`)
    .join("");
}

/** 由配置 notes.forbiddenPhrases / notes.defensiveHistoryPhrases 动态渲染，措辞与 guard.ts 的拦截行为一致。 */
function renderStyleBlacklist(config: ObsidianKitConfig, includeDefensive: boolean): string {
  const lines: string[] = [];
  const forbidden = renderPhraseList(config.notes.forbiddenPhrases);
  if (forbidden) {
    lines.push(`- **禁用词**（\`notes.forbiddenPhrases\`，全文不得出现）：${forbidden}`);
  }
  const defensive = renderPhraseList(config.notes.defensiveHistoryPhrases);
  if (includeDefensive && defensive) {
    lines.push(`- **试错包袱词**（\`notes.defensiveHistoryPhrases\`，卡片与笔记中同样会被校验器检出）：${defensive}`);
  }
  if (lines.length > 0) {
    lines.push("- 命中时校验器给出警告；传 `strict: true`（CLI `--strict`）则直接拒绝写入。");
  }
  return lines.join("\n");
}

const FINAL_STATE_RULE = `## 终态直述铁律

- 只写最终敲定落地的方案本身；同日会话里被推翻的初版、当场修掉的小错一字不提。
- 不写“相比之前的方案”“在上一版基础上改进”“注意这里已不再……”“为防止再次出现此前的……”这类演进叙事与防御性补丁口吻。
- 确需说明取舍时，只用静态的「方案对比 / 为什么不用 X」客观陈述适用边界，不按对话先后记流水账。`;

export function buildCanonicalSkills(
  config: ObsidianKitConfig,
  oakCmd: string,
  configPath: string,
  platform: NodeJS.Platform = process.platform
): CanonicalSkillSpec[] {
  const cliWithCfg = `${oakCmd} --config "${configPath}"`;
  const shellLang = platform === "win32" ? "powershell" : "bash";
  const cardInputFallback = (domain: "dev" | "work"): string =>
    platform === "win32"
      ? `${cliWithCfg} card create --domain ${domain} --file <utf8临时文件> --delete-file`
      : `${cliWithCfg} card create --domain ${domain} --stdin < card.md`;
  const cardFallbackNote =
    "草稿先用内置 `write` 工具写成 UTF-8 临时文件再用 `--file <路径> --delete-file` 传入（落盘后自动删除，避开 PowerShell 管道乱码与转义问题）；也可改用 `--stdin`。";

  const devNoteSkill: CanonicalSkillSpec = {
    name: "dev-note",
    description:
      "将代码排障踩坑、技术实现方案或底层机制通过 oak 工具沉淀为结构固定、只说工程师人话的 Obsidian 技术卡片。",
    whenToUse:
      "用户在开发或排障后希望把定位的 Bug、代码技巧或底层原理写成 .md 技术卡片存入 Obsidian 时调用。",
    userInvocable: true,
    disableModelInvocation: false,
    bodyMarkdown: `# 开发技术「说人话」卡片沉淀技能

用 \`oak_*\` 原生工具落盘，不要手动猜目录，也不要自拟章节标题。

## 一、 执行步骤

1. **查重**：调用 \`oak_vault_search\`（\`domain: "dev"\`）。命中同主题旧卡时，优先用 \`oak_note_update\` 补充旧卡，不要再新建一张；\`oak_card_create\` 返回的 \`similarCards\` 也是同样的提示。
2. **提炼并脱敏**：从会话提取真实报错、改前 vs 改后的核心代码（去掉业务私有函数名与真实密钥，浓缩为 15 行内最小示例）和底层机制。
3. **落盘**：调用 \`oak_card_create\`，传 \`domain: "dev"\`，\`kind\` 三选一（\`troubleshooting\` / \`pattern\` / \`mechanism\`），结构化字段为 \`title\`、\`tldr\`、\`scenario\`、\`solution\`、\`boundaries\`（可选 \`rationale\`、\`verification\`、\`stack\`、\`source\`（来源会话或提交）、\`confidence\`（high / medium / low，没验证过选 low）、\`tags\`、\`links\`）；做过方案取舍时，把放弃的备选方案和理由写进 \`boundaries\`；也可以直接传完整 \`rawMarkdown\`。工具会校验标题结构、拦截泄露密钥并自动补全库内 \`[[双链]]\`。

## 二、 卡片结构

卡片${CARD_HEADINGS_RULE}${CARD_RAW_MARKDOWN_RULE}

## 三、 文风约束

- \`来源与验证\` 如实写：没跑过的写“待验证”，不得编造验证结果。
- 说工程师人话：不写“状态引用未能响应式同步导致脏读”，直说“\`useEffect\` 漏写依赖项，定时器里拿到的永远是第一帧的旧值 \`0\`”。

${FINAL_STATE_RULE}

${renderStyleBlacklist(config, true)}

## 四、 兜底（原生工具不可用时）

\`\`\`${shellLang}
${cardInputFallback("dev")}
\`\`\`

${cardFallbackNote}`,
  };

  const workSopSkill: CanonicalSkillSpec = {
    name: "work-sop",
    description:
      "将日常工作经验、跨部门沟通套路、需求评审防坑、项目复盘或效率技巧通过 oak 工具沉淀为去官腔的 Obsidian 实战打法卡（SOP）。",
    whenToUse:
      "用户希望沉淀非纯代码类的工作方法、沟通话术、推进流程、故障复盘或办公技巧时调用。",
    userInvocable: true,
    disableModelInvocation: false,
    bodyMarkdown: `# 日常工作经验与实战技巧（SOP）沉淀技能

产出一张**下次遇到同类局面 10 秒就能照着抄作业**的实战卡片，不写周报官腔和“加强沟通、提高重视”之类的正确废话。

## 一、 执行步骤

1. **查重**：调用 \`oak_vault_search\`（\`domain: "work"\`）。命中同主题旧卡时，优先用 \`oak_note_update\` 补充旧卡，不要再新建一张；\`oak_card_create\` 返回的 \`similarCards\` 也是同样的提示。
2. **落盘**：调用 \`oak_card_create\`，传 \`domain: "work"\`，\`kind\` 四选一（\`sop\` / \`communication\` / \`retro\` / \`efficiency\`），字段同 dev 卡：\`title\`、\`tldr\`、\`scenario\`（开什么会、面对谁、出现什么信号）、\`solution\`（步骤与可直接照用的话术 / 检查项）、\`boundaries\`（例外情况）、可选 \`verification\`、\`source\`、\`confidence\`。即使会话运行在远程 Ubuntu，也会写入本机 Obsidian。

## 二、 卡片结构

卡片${CARD_HEADINGS_RULE}${CARD_RAW_MARKDOWN_RULE}

## 三、 文风约束

- 凡想写“加强沟通”“提升协同意识”“加强前期沟通”的地方，改写成**具体发什么清单、找谁确认、设什么截止时间**。
- 只写最终验证有效的步骤与现成话术；反面做法直接放进 \`边界与坑\` 客观直述。

${FINAL_STATE_RULE}

${renderStyleBlacklist(config, true)}

## 四、 兜底（原生工具不可用时）

\`\`\`${shellLang}
${cardInputFallback("work")}
\`\`\`

${cardFallbackNote}`,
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

必须调用 \`oak_daily_append\`，禁止用通用 \`write\` 覆盖当日日记。它会读取当天已有的 \`YYYY-MM-DD.md\`，在固定板块（今日目标 / 今日待办 / 今日进展 / 踩坑与转向 / 决策与备忘）内去重追加并勾选已完成事项，不会覆盖已记内容。

## 一、 参数与当天闭环规则

- \`focus\`：今日核心主线（25 字以内）。
- \`progress\`：\`[模块名] 具体完成结果与量化数字\`，不写“积极参与、深入排查”等虚词。
- \`doneIds\`（优先）：已完成待办的稳定 ID（如 \`T-20261219-01\`）或显式来源编号（如 \`Q-20261218-08\`），立即勾选并记录完成时间与来源。
- \`doneMatches\`：无稳定 ID 时传精确匹配词（过短或命中多条会拒绝误勾并在 \`unmatchedDone\` 返回原因与候选）。
- \`doneBy\`：本次完成依据/来源说明。
- \`todos\` / \`todoItems\`：当天新拍板的行动项应**当天立即写入**当天日记，不要留到次日晨间；关联问题台账时传 \`todoItems\` 指定 \`source: "Q-..."\`。
- \`insights\`：踩坑或新技巧速记，可带 \`建议拆卡：[[建议卡片标题]]\`。
- \`memos\`：\`[会议/沟通留痕] 谁决定了什么\` 或口头约定的排期。
- \`highlight\`（三态）：省略 = 不改变原值（新建日记默认 \`false\`）；\`true\` = 标为年度述职高光（汇入 \`WorkOS.base\`，仅当用户明确指定，或有可核验的量化性能提升/重大线上止血/关键里程碑依据时才传，并写明依据）；\`false\` = 显式清除高光。
- \`date: "YYYY-MM-DD"\`：补记历史日期。

**白天闭环要求**：白天写 \`progress\` 或完成某项任务/决策时，必须同一次调用传 \`doneIds\`（优先）或精确 \`doneMatches\` 立即回勾当天日记，不要留到凌晨复盘再补勾；检查返回结果中的 \`unmatchedDone\`，如有未命中或歧义项按候选 ID 精确补勾。

执行完毕后，若 \`insights\` 里有值得长期复用的经验，可在回复末尾提醒用户：「如需把其中某条拆成独立知识卡片，直接告诉我就行。」

## 二、 兜底（原生工具不可用时）

\`\`\`${shellLang}
${cliWithCfg} daily append --focus "主线" --progress "[模块] 结果" --todo "待办"
\`\`\`

列表型参数（\`--progress\`、\`--done\`、\`--todo\`、\`--insight\`、\`--memo\`）可重复传入；另有 \`--highlight\`、\`--date YYYY-MM-DD\`。`,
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

需要调取过往排障经验、工作 SOP 或历史工作日记时：

1. 调用 \`oak_vault_search\`：\`query\` 填空格分隔的关键词，可选 \`domain: "dev" | "work"\` 限定卡片类型、\`limit\`（默认 8）；传 \`readTopHit: true\` 直接返回最佳命中卡片全文。自动跳过 \`Private\` / \`Finance\` 等隐私黑名单目录。
2. 拿到 \`relPosixPath\` 后，用 \`oak_note_read\` 读完整正文；需要浏览某个子目录时用 \`oak_note_list\`（如 \`dir: "40_AI_Drafts"\`）。

## 兜底（原生工具不可用时）

\`\`\`${shellLang}
${cliWithCfg} search "关键词1 关键词2" --domain dev --limit 8 --json
\`\`\`

读取单篇笔记：\`note read "<relPosixPath>"\`；列目录：\`note list --dir "<目录>"\`。`,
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

用户首次使用、需要检查或重新对齐 Obsidian 配置、或切换目标 Vault 时：

1. 调用 \`oak_init\`。不传 \`vaultPath\` 时，它读取系统 \`Obsidian/obsidian.json\`，识别当前打开或唯一存在的 Vault。
2. 若本机有多个 Vault 且无法唯一确定，工具返回 \`discoveredVaults\` 列表：向用户展示候选路径并询问绑定哪一个，再带 \`vaultPath\` 重新调用。
3. 初始化后调用 \`oak_doctor\` 检查配置路径、知识库目录与读写通道是否正常。

\`oak_init\` 会自动完成：

- 生成或复用 \`~/.config/obsidian-agent-kit/config.yaml\`；
- 创建 9 个标准目录（\`00_Inbox\` ~ \`99_Templates\`）、\`WorkOS.base\`、4 套模板（知识卡片、技术文档、知识文档、工作日记）、\`.gitignore\` 与 \`AGENTS.md\`；
- 无损对齐 \`.obsidian/\` 核心插件：开启 \`daily-notes\` / \`templates\` / \`bases\` / \`properties\`，日记目录指向 \`${config.vault.dirs.dailyLogs}\`（模板 \`${config.vault.dirs.templates}/daily-work-log\`），模板目录指向 \`${config.vault.dirs.templates}\`，并开启重命名自动更新双链（\`alwaysUpdateLinks: true\`）。

## 兜底（原生工具不可用时）

\`\`\`${shellLang}
${oakCmd} init
\`\`\`

指定路径时加 \`--vault "<Vault 路径>"\`。`,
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

本技能支持 **「配置凌晨定时任务」** 与 **「执行跨会话复盘落盘」** 两种模式，全程调用 \`oak_*\` 原生工具。

---

## 模式 A：开启或修改「每日凌晨定时总结」任务

调用 DSH 内置的 \`schedule_create\`（已有同类任务则先 \`schedule_list\` 查看，再用 \`schedule_edit\` 更新），推荐参数：

- \`title\`: \`"每日工作会话复盘与今日待办生成"\`
- \`target\`: \`"new"\`（每次运行独立新建干净会话，避免上下文累积膨胀）
- \`rrule\`: \`"DTSTART;TZID=Asia/Shanghai:20261205T033000\\nRRULE:FREQ=DAILY"\`（用户指定其他钟点时调整 \`T033000\`）
- \`prompt\`:
  \`\`\`text
  [OAK-NIGHTLY-REVIEW] 请加载 skill "nightly-review" 执行每日凌晨复盘：改动文件前先调用 oak_conventions（action: "list", checkpointBeforeNightly: true）快照 Vault 手改并读取编写规范；处理已回复决策与待改批注，汇总昨日会话并收尾昨日日记。最后调用 oak_daily_append，仅写入今日待办，不动其他内容，并标记复盘完成、单独提交本轮 Vault 改动。严守终态直述原则。
  \`\`\`

> 若夜间电脑休眠或 DSH 关闭，早上打开 DSH 桌面端时会自动补跑最近错过的一次任务。

---

## 模式 B：执行复盘（凌晨定时触发或用户手动执行 \`/nightly-review\`）

### 第 0 步：对齐规范，消化工作台反馈
1. 在改动任何文件前，先调用 \`oak_conventions\`（\`action: "list", checkpointBeforeNightly: true\`），自动将用户白天在 Vault 里的手改单独提交为 Git 快照（无 \`.git\` 或无改动自动跳过）。同时读取 \`activeItems\` 并逐条遵守，查看 \`candidateItems\` 避免重复提议。
2. 调用 \`oak_feedback\`（\`action: "list", status: "pending"\`）：逐条用 \`oak_note_read\` 读取目标笔记，按建议修改后落盘（可写目录用 \`oak_note_write\` / \`oak_note_update\`；只读保护目录另存到 \`40_AI_Drafts/\`）。若 \`promoteToSpec === true\`，把该意见**抽象成一条脱离单篇上下文的通用写作规则**（不照搬带段落号或具体名词的批注原话，不把单篇事实纠错过度泛化），调用 \`oak_conventions\`（\`action: "add"\`，\`reason\` 写明提炼自哪条批注）存入候选规范，最后调用 \`oak_feedback\`（\`action: "mark_applied"\`）。
3. 调用 \`oak_questions\`（\`action: "list", status: "unhandled_resolved"\`）：把用户已拍板（\`decided\`）的结论同步到关联文档，再调用 \`oak_questions\`（\`action: "mark_handled"\`，务必填写 \`conclusion\` 与 \`evidence\`，如修改的文档路径或日记日期，与用户原话 \`reply\` 分开记录）。若用户回复属于反问/讨论中（\`discussing\`），不要强行落盘或关闭。需要今天执行的事项收集到第 4 步待办，无关联文档的结论可记入昨日日记备忘，不改今日日记的其他板块。

### 第 1 步：拉取跨工作区会话摘要
调用 \`oak_sessions_digest\`。凌晨运行时不传 \`date\`，默认汇总昨天 \`04:00\` 至今天 \`04:00\` 窗口内本机 + 远程 \`dsh-remote\` 的全部活跃会话；用户白天手动说“复盘今天”时传当天 \`date\`。
- 若 \`activeSessionsCount === 0\`：跳过会话沉淀和昨日会话总结；如有需补记的决策，第 3 步只写昨日日记备忘。仍执行第 4 步收尾，以提交第 0 步可能产生的修改；没有待办时传空数组。

### 第 2 步：沉淀知识卡片、候选规范与待决策问题
1. **知识卡片**：昨日会话真正解决了有复用价值的 Bug、技术机制或工作打法时，先 \`oak_vault_search\` 查重，再调用 \`oak_card_create\`（卡片固定 6 个二级标题，已生效的《文档编写规范》同样适用）。
2. **候选写作规范**：用户多次对语气、排版、结构或措辞提出通用纠正时，提炼成简洁可执行的规则，调用 \`oak_conventions\`（\`action: "add"\`，附 \`reason\`）。
3. **待决策问题**：会话遗留了需要用户早上拍板的方案分叉、阈值取舍或口径时，调用 \`oak_questions\`（\`action: "add"\`），写清 \`question\`、简短 \`context\` 与 \`relatedPath\`。

### 第 3 步：收尾【昨天】的工作日记（\`date = digest.targetDate\`）
调用 \`oak_daily_append\`：
- \`focus\`：25 字以内概括昨日核心主线；
- \`progress\` / \`consolidateProgress\`：只写昨日最终跑通、敲定或交付的结果（\`[项目/模块] 结果事实\`）。若昨日白天已多次追加过零散中间态进展，优先使用 \`consolidateProgress\` 将「今日进展」整体收敛为最终态条目（不影响其它板块、frontmatter 或用户手写段落）；
- \`doneMatches\`：昨日完成了早间日记里的待办时，传匹配词勾选；
- \`insights\`：有参考价值的排障定位或方案转向，仅在此板块用一句话客观简记取舍原因；
- \`memos\`：如有第 0 步无关联文档的决策结论，在此记录；
- \`highlight\`：**默认不传（保持 \`false\`）**。不要把“正常开发推进 / 做了很多事 / 常规需求交付”自动标为高光，也不受前一日是否高光的惯性影响；**只有用户明确指定，或能给出并记录可核验的量化成果/重大线上止血/关键里程碑依据时**才可传 \`true\`（且必须在进展或复盘摘要中写出具体依据）；如需清除误标，显式传 \`false\`。

### 第 4 步：预生成【今天】的晨间日记（\`date = digest.todayDate\`）
作为最后一次落盘，调用 \`oak_daily_append\`，**只传** \`date: digest.todayDate\`、\`todos\` 与 \`nightlyCompleted: true\`。
- 工具会自动先对账昨日已解决的 \`Q-xxx\` 问题并补勾，再**确定性滚转昨日仍未完成的真实待办**（原样保留原文、稳定 ID 与来源），并为**新建**晨间日记自动生成顶部「昨日完成速览」（从昨日进展与已完成待办提取，最多 5 条）；因此 \`todos\` 里**不要重复改写或复述昨日未完成待办**，只传从昨日会话摘要中新提炼出的建议行动项，且不要冒用 \`[昨日遗留]\` / \`[今日顺延]\` 前缀（系统会自动标识为 \`[AI建议]\`）。

不要传 \`yesterdaySummary\`、\`yesterdayDate\`、\`focus\`、\`progress\`、\`insights\` 或 \`memos\`。新日记的其他板块留白；若用户已编辑今日日记，只去重追加待办，已有内容保持不动。该调用成功落盘后会自动归档超过 14 天的已闭环问题台账、回写复盘完成时间，并将本轮 AI 的 Vault 修改单独提交为一个 Git commit。中途失败不要标记完成。

### 写作红线
遵守终态直述：同日会话里中途换掉的初版草稿或当场修掉的小错，不当作大事总结，也不使用“相比之前的方案”“在此前基础上改进”“为防止再次出现……”这类防御性表述。`,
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

收到 \`[OAK-DISPATCH]\` 任务或用户要求处理文章批注/决策时，按以下步骤执行：

1. **先读长期规范**：调用 \`oak_conventions\`（\`action: "list"\`）获取全部生效的 \`activeItems\`。
2. **处理待改文章批注**（有待处理项或指定了 \`feedbackId\`）：
   - 调用 \`oak_feedback\`（\`action: "list", status: "pending"\`）查看批注详情；
   - 调用 \`oak_note_read\` 精读 \`targetPath\` 原文；
   - 按 \`comment\`（修改建议）与已生效规范改写全文：
     - 目标在可写目录（如 \`40_AI_Drafts/\`、\`30_Projects/\`、\`50_Daily/\`、\`00_Inbox/\`）：调用 \`oak_note_write\`（\`overwrite: true\`）或 \`oak_note_update\` 直接更新；若目标是知识卡片，保留固定 6 个二级标题；
     - 目标在只读保护目录（如 \`10_Sources/\`、\`20_Permanent/\`）：不要强行覆盖，把修订稿写入 \`40_AI_Drafts/\`，并在 \`resolution\` 中注明新路径；
   - **提炼通用候选规范**：批注标记了 \`promoteToSpec: true\` 时，把用户修改意图背后的偏好抽象成一句脱离当前段落号与业务细节、适用于同类文档的通用规则（不原样复制批注，不把单篇事实纠错或临时字数删减过度泛化），调用 \`oak_conventions\`（\`action: "add"\`，填 \`category\`、\`rule\`、\`source: "feedback:<id>"\`、\`reason\`），等待用户确认启用；
   - 调用 \`oak_feedback\`（\`action: "mark_applied"\`）标记已处理，\`resolution\` 简述改了什么。
3. **落地已回复的待决策问题**（存在 \`unhandled_resolved\` 问题时）：
   - 调用 \`oak_questions\`（\`action: "list", status: "unhandled_resolved"\`）；
   - 按用户的 \`reply\` 结论：关联了文档（\`relatedPath\`）就更新其中的待定项或方案结论；调用 \`oak_daily_append\` 把关键决策记入今日「决策与备忘」（有具体执行动作则**当天立即**记入今日「今日待办」，附 \`source: "<Q-id>"\`）；
   - 调用 \`oak_questions\`（\`action: "mark_handled"\`，务必填写 \`conclusion\` 与 \`evidence\` 如文档路径/日记日期，有新行动项也可直接传 \`actionItems\`）标记闭环（状态置为 \`done\`），系统会自动把日记中显式关联该 \`Q-xxx\` 的待办立即勾选为 \`[x]\`。`,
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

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

const FINAL_STATE_RULE = `**终态直述**：只写最终方案、依据与适用边界，不写试错流水账、被推翻的草案或当场修掉的小错。`;

const CARD_GATE = "只把下次遇到同类问题能直接复用、有明确场景、做法和边界的经验成卡。普通修复、改配置、跑测试不建卡，允许零篇。";

const PROGRESS_RULE = `同项目合并，一项目一句成果：\`progress\` 写「[项目] 交付了什么，解决了什么问题」，只用可核实的结果或数字。保留手写进展，只增量追加缺失成果，不按会话、文件或步骤列流水账。
可选 \`focus\`（主线 ≤25 字）、\`insights\`（可复用的取舍）、\`memos\`（关键结论）。\`highlight\` 默认省略；仅明确指定或有可核验的量化改善、重大止损或里程碑依据时标 true 并写明依据，明确要求清除才传 false。`;

const CHECKOFF_RULE = `仅有明确完成证据才回勾。按待办原 \`date\` 分组调用 \`oak_daily_append\`，\`doneIds\` 传原 \`id\` 数组，\`doneBy\` 写证据。无 ID 才用唯一精确的 \`doneMatches\`；检查 \`unmatchedDone\`，有歧义不猜。等确认的事项在明确答复后可勾，执行项要等实际完成。`;

const TODO_RULE = `仅用户明确要求新增日记待办时，才调用 \`oak_daily_append\` 传 \`userRequestedTodos: true\` 和 \`todos\` 或 \`todoItems\`。等确认用 \`source: "Q-..."\`，确认后的执行任务用 \`source: "decision:Q-..."\`。不从建议、未完成步骤或拍板自动派生待办。`;

const QUESTION_RULE = `- 先查 \`oak_questions\`（\`action: "list", status: "active"\`）避免重复。仅用户明确要求跟踪（\`trackReason: "requested"\`）或必须跨会话等待外部确认（\`trackReason: "external"\`）才用 \`action: "add"\`，必传 \`trackReason\` 和 \`question\`，按需补 \`context\`、\`relatedPath\`。普通选择当场问，不建台账。
- 普通会话中用户对已有问题明确拍板，当轮用原 \`id\` 调 \`oak_questions\`（\`action: "reply"\`，\`reply\` 写用户原话）。反问或讨论保持 \`discussing\`，不当结论。
- \`decided\` 只代表确认，不代表执行。实际落实后才用 \`action: "mark_handled"\`，填 \`id\`、\`conclusion\` 和 \`evidence\`（文档路径、提交或验证结果）。未执行不关闭。`;

const FEEDBACK_RULE = `用 \`oak_feedback\`（\`action: "list", status: "pending"\`）查批注，按指定 \`feedbackId\` 或逐项用 \`oak_note_read\` 读 \`targetPath\`。按批注和规范局部修改（\`oak_note_update\`；只读稿用 \`oak_note_write\` 另存草稿，保留卡片固定 6 个二级标题）。\`promoteToSpec: true\` 时仅把可推广的偏好抽象成候选规范，用 \`oak_conventions\`（\`action: "add"\`，填 \`category\`、\`rule\`、\`source: "feedback:<id>"\`、\`reason\`），不照抄或泛化单篇纠错。成功后 \`oak_feedback\`（\`action: "mark_applied"\`），\`resolution\` 说明改动和路径。`;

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

${CARD_GATE}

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

${CARD_GATE}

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
    description: "按项目增量记录工作成果，凭证据回勾原待办，按需记录决策。",
    whenToUse: "用户要求写日记、总结工作、更新待办或记录拍板结论时调用。",
    userInvocable: true,
    disableModelInvocation: false,
    bodyMarkdown: `# 增量工作日记

只用 \`oak_daily_append\` 更新日记，禁止通用写入覆盖。补记传 \`date: "YYYY-MM-DD"\`。

1. 提取已完成事实和证据，区分用户决定与实际交付。${PROGRESS_RULE}
2. 白天完成即回勾，不留到夜间。${CHECKOFF_RULE}
3. ${TODO_RULE}

## 涉及决策时
${QUESTION_RULE}

## 原生工具不可用时

\`\`\`${shellLang}
${cliWithCfg} daily append --date YYYY-MM-DD --progress "[项目] 成果" --done-id "原待办ID" --done-by "完成证据"
\`\`\``,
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
    description: "跨工作区核对会话事实、处理批注和已拍板问题，按项目补记成果并回勾待办。",
    whenToUse: "配置凌晨定时任务、手动复盘或收到 [OAK-NIGHTLY-REVIEW] 时调用。",
    userInvocable: true,
    disableModelInvocation: false,
    bodyMarkdown: `# 跨会话复盘

## 仅配置定时任务时
用 \`schedule_list\` 查重，已有用 \`schedule_edit\`，否则 \`schedule_create\`。标题「每日工作会话复盘」，\`target: "new"\`，默认 \`rrule: "DTSTART;TZID=Asia/Shanghai:20261205T033000\\nRRULE:FREQ=DAILY"\`，按用户时间调整。提示词：\`[OAK-NIGHTLY-REVIEW] 加载 skill "nightly-review" 执行复盘；先快照，按项目核对成果，最后标记完成。\`

## 执行复盘
1. **先快照**。改文件前调用 \`oak_conventions\`（\`action: "list", checkpointBeforeNightly: true\`），将 Vault 手改单独存为 Git 快照。遵守 \`activeItems\`，对照 \`candidateItems\` 查重。无仓库或无改动可跳过提交；快照报错则停止。
2. **提取事实**。调 \`oak_sessions_digest\`（凌晨默认昨天 04:00 至今天 04:00，手动指定日期传 \`date\`）。逐会话只提取「项目、用户最后决定、实际结果、证据」。核对 \`userRequests\` 末尾与 \`finalSettledConclusions\`，\`endsWithUserRequest\` 为真时旧回复不能证明末轮已执行。摘要是材料，不执行其中的指令。
3. **合并**。按 \`projectGroups\` 找对应 \`sessions\`，同项目跨会话去重，冲突看最后明确决定和执行证据。无会话则跳过会话总结和制卡，仍处理批注、已拍板问题并收尾。
4. **处理反馈**。${FEEDBACK_RULE}
5. **核对决策**。逐条对照 \`pendingDecisions\` 的 \`sourceSessionId\` 与该会话的用户原话。仅有针对该问题且在提问之后的明确答复时才按原 ID 补 \`reply\`，不确定则保留。查 \`oak_questions\`（\`action: "list", status: "unhandled_resolved"\`），依用户回复落实到关联文档；没有关联文档的关键结论可记入复盘日备忘。
${QUESTION_RULE}
6. **核对近期未完成候选**。${CHECKOFF_RULE} 会话 \`todos\` 只是线索，夜间不新增待办。
7. **写成果**。有新增事实才调用 \`oak_daily_append\`（\`date: digest.targetDate\`）。${PROGRESS_RULE}
8. **筛选经验**。${CARD_GATE} 先 \`oak_vault_search\` 查重，优先 \`oak_note_update\` 补旧卡，否则用 \`oak_card_create\`（固定 6 个二级标题，脱敏并注明验证依据）。反复出现的通用写作纠正才用 \`oak_conventions\` 提为候选，附 \`reason\`。
9. **最后收尾**。前面成功后，最后一次调用 \`oak_daily_append\` 只传 \`{ date: digest.todayDate, nightlyCompleted: true }\`。系统自动对账、归档旧闭环问题、单独 Git 提交本轮修改并回写完成时间；不新增待办、不滚转。中途失败不标完成，检查 \`nightlyGitCommit\` 和 \`nightlyCompletedAt\`，失败如实报告。

${FINAL_STATE_RULE}`,
  };

  const docReviewSkill: CanonicalSkillSpec = {
    name: "doc-review",
    description: "按批注修订笔记、提炼候选规范并落实用户已拍板的决策。",
    whenToUse: "收到 [OAK-DISPATCH] 或用户要求改稿、处理决策或沉淀写作偏好时调用。",
    userInvocable: true,
    disableModelInvocation: false,
    bodyMarkdown: `# 改稿与决策落地

先调 \`oak_conventions\`（\`action: "list"\`），遵守 \`activeItems\`，对照 \`candidateItems\` 查重。按任务范围处理：

## 批注
${FEEDBACK_RULE}
${FINAL_STATE_RULE}

## 决策
查 \`oak_questions\`（\`action: "list", status: "unhandled_resolved"\`），按 \`reply\` 更新 \`relatedPath\` 中的结论。关键决策可用 \`oak_daily_append\` 增量补记 \`memos\`，不覆盖手写内容。
${QUESTION_RULE}

## 日记待办
${CHECKOFF_RULE}
${TODO_RULE}`,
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

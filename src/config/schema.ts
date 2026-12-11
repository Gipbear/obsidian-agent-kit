import { z } from "zod";

export const VaultDirsSchema = z.object({
  inbox: z.string().min(1).default("00_Inbox"),
  sources: z.string().min(1).default("10_Sources"),
  permanent: z.string().min(1).default("20_Permanent"),
  projects: z.string().min(1).default("30_Projects"),
  devNotes: z.string().min(1).default("40_AI_Drafts/Dev"),
  workSops: z.string().min(1).default("40_AI_Drafts/Work"),
  dailyLogs: z.string().min(1).default("50_Daily"),
  archive: z.string().min(1).default("90_Archive"),
  templates: z.string().min(1).default("99_Templates"),
});

export type VaultDirs = z.infer<typeof VaultDirsSchema>;
export type VaultDirKey = keyof VaultDirs;

export const DEFAULT_FORBIDDEN_PHRASES = [
  "总而言之",
  "综上所述",
  "在现代软件开发中",
  "值得注意的是",
  "赋能",
  "抓手",
  "对齐颗粒度",
  "拉通",
  "组合拳",
  "强有力的支撑",
  "优雅地解决",
];

export const DEFAULT_DEFENSIVE_HISTORY_PHRASES = [
  "相比之前的方案",
  "在此前方案的基础上",
  "在上一版方案中",
  "原本我们采用",
  "起初我们尝试",
  "一开始我们",
  "后来我们改用",
  "注意这里已经不再",
  "为避免再次出现此前",
];

export const ObsidianKitConfigSchema = z.object({
  version: z.literal(1).default(1),
  vault: z.object({
    path: z.string().min(1),
    dirs: VaultDirsSchema.default({}),
  }),
  security: z
    .object({
      readOnlyDirs: z.array(z.string()).default(["10_Sources", "20_Permanent"]),
      denyDirs: z.array(z.string()).default(["Private", "Finance", ".git", ".obsidian"]),
      blockSecretsOnWrite: z.boolean().default(true),
      /**
       * Vault 根目录下的元文件：它们会被注入 Agent 的系统提示词或决定协作规则，
       * 通用写入工具（oak_note_write / update / move / delete）一律拒绝修改，
       * 只能经专用工具（oak_conventions、oak_questions 等）或用户在 Obsidian 中编辑。
       */
      protectedFiles: z.array(z.string()).default(["AGENTS.md", "CLAUDE.md", "Writing_Spec.md"]),
    })
    .default({}),
  backend: z
    .object({
      mode: z.enum(["auto", "rest-api", "obsidian-cli", "filesystem"]).default("auto"),
      obsidianCli: z
        .object({
          bin: z.string().min(1).default("obsidian"),
          timeoutMs: z.number().int().positive().default(5000),
        })
        .default({}),
      restApi: z
        .object({
          baseUrl: z.string().url().default("http://127.0.0.1:27123"),
          apiKeyEnv: z.string().min(1).default("OBSIDIAN_REST_API_KEY"),
          insecureTls: z.boolean().default(true),
          timeoutMs: z.number().int().positive().default(5000),
        })
        .default({}),
    })
    .default({}),
  notes: z
    .object({
      fileNameStyle: z.enum(["date-slug", "title"]).default("date-slug"),
      autoLinkExistingNotes: z.boolean().default(true),
      forbiddenPhrases: z.array(z.string()).default(DEFAULT_FORBIDDEN_PHRASES),
      defensiveHistoryPhrases: z.array(z.string()).default(DEFAULT_DEFENSIVE_HISTORY_PHRASES),
    })
    .default({}),
  agents: z
    .object({
      dsh: z
        .object({
          enabled: z.boolean().default(true),
          dshHome: z.string().min(1).default("~/.dsh"),
          manageGlobalAgentsMd: z.boolean().default(true),
          sandboxAllowedDirKeys: z
            .array(
              z.enum([
                "inbox",
                "sources",
                "permanent",
                "projects",
                "devNotes",
                "workSops",
                "dailyLogs",
                "archive",
                "templates",
              ])
            )
            .default(["devNotes", "workSops", "dailyLogs", "inbox"]),
        })
        .default({}),
      opencode: z
        .object({
          enabled: z.boolean().default(false),
          configDir: z.string().min(1).default("~/.config/opencode"),
        })
        .default({}),
      cursor: z
        .object({
          enabled: z.boolean().default(false),
          rulesDir: z.string().min(1).default(".cursor/rules"),
        })
        .default({}),
    })
    .default({}),
});

export type ObsidianKitConfig = z.infer<typeof ObsidianKitConfigSchema>;

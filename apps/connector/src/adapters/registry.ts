import { CONTRACT_SCHEMA_VERSION, type ToolAdapterCapability, type ToolAdapterReport } from "@skillstudio/contracts";

const codexDocs = "https://learn.chatgpt.com/docs/agent-configuration/agents-md";
const skillDocs = "https://learn.chatgpt.com/docs/build-skills";
const claudeDirectoryDocs = "https://code.claude.com/docs/en/claude-directory";
const traeDocs = "https://docs.trae.cn/ide_rules";
const workbuddyProjectDocs = "https://www.codebuddy.cn/docs/workbuddy/From-Beginner-to-Expert-Guide/Function-Description/Project";
const codebuddyDirectoryDocs = "https://www.codebuddy.cn/docs/cli/codebuddy-dir";
const qoderRulesDocs = "https://docs.qoder.com/user-guide/rules";
const deepseekSkillsDocs = "https://github.com/deepseek-ai/deepseek-harness/blob/master/docs/subsystems/skills.md";
const deepseekInstructionsDocs = "https://github.com/deepseek-ai/deepseek-harness/blob/master/packages/context/agent-instructions/README.md";

function capability(
  key: ToolAdapterCapability["key"],
  status: ToolAdapterCapability["status"],
  summary: string,
  evidence: ToolAdapterCapability["evidence"],
): ToolAdapterCapability {
  return { key, status, summary, evidence };
}

function documentation(claim: string, source: string, url: string): ToolAdapterCapability["evidence"][number] {
  return { kind: "official_documentation", claim, source, url };
}

const implementationEvidence: ToolAdapterCapability["evidence"] = [
  { kind: "implementation", claim: "SkillStudio 仅对本次会话授权的规则根目录执行文件读取与显式写入。", source: "本地规则仓库实现" },
];

const noLoadEvidence: ToolAdapterCapability["evidence"] = [
  { kind: "manual", claim: "SkillStudio 不启动目标工具，也没有验证工具是否加载该文件；保存成功不代表工具已加载。", source: "MVP 执行边界" },
];

const nativeRuleWriteEvidence: ToolAdapterCapability["evidence"] = [
  { kind: "implementation", claim: "已发现的宿主原生 Markdown 规则可在获授权根目录中显式编辑并进行版本冲突保护；该格式不支持创建新文件或作为转换/同步目标。", source: "RuleRepository 与 Connector 写入请求校验" },
];

function domesticAdapter(options: {
  id: string;
  displayName: string;
  summary: string;
  supportedFormats: ToolAdapterReport["supportedFormats"];
  locations: ToolAdapterReport["locations"];
  docs: ToolAdapterCapability["evidence"];
  implementationClaim: string;
}): ToolAdapterReport {
  const discoveryEvidence: ToolAdapterCapability["evidence"] = [
    ...options.docs,
    { kind: "implementation", claim: options.implementationClaim, source: "root-suggestions.ts、formats.ts 与 RuleRepository" },
  ];
  return {
    schemaVersion: CONTRACT_SCHEMA_VERSION,
    id: options.id,
    displayName: options.displayName,
    summary: `${options.summary} 本报告不证明宿主已加载。`,
    status: "partial",
    supportedFormats: options.supportedFormats,
    locations: options.locations,
    capabilities: [
      capability("discovery", "supported", "按已登记根类型仅发现官方文档及实现明确覆盖的规则路径；用户级路径需先在配对时显式选择并授权。发现不代表宿主已加载。", discoveryEvidence),
      capability("read", "supported", "可读取授权范围内已发现的 Markdown 原文。", implementationEvidence),
      capability("write", "supported", "可显式编辑已发现的宿主原生 Markdown 规则并执行版本冲突保护；不支持新建此类规则，也不可作为转换或同步目标。", nativeRuleWriteEvidence),
      capability("loadVerification", "unsupported", "SkillStudio 不启动该宿主，也无法确认某个会话是否加载了规则。", noLoadEvidence),
    ],
  };
}

/**
 * Static, source-backed descriptions of known rule conventions. These reports
 * describe product support, not a probe of the current machine or proof that a
 * target tool has loaded a rule.
 */
export function listToolAdapters(): ToolAdapterReport[] {
  return [
    {
      schemaVersion: CONTRACT_SCHEMA_VERSION,
      id: "agents-md",
      displayName: "通用 AGENTS.md",
      summary: "适用于采用 AGENTS.md 项目指令约定的工具；SkillStudio 只确认文件在授权目录中。",
      status: "supported",
      supportedFormats: ["agents"],
      locations: [
        { scope: "repository", pattern: "<授权根目录>/**/AGENTS.md", purpose: "项目或子目录指令" },
      ],
      capabilities: [
        capability("discovery", "supported", "扫描授权根目录内的 AGENTS.md；不会扫描未授权的用户目录。", [
          { kind: "implementation", claim: "规则扫描器在已授权根目录内发现 AGENTS.md。", source: "本地规则仓库实现" },
        ]),
        capability("read", "supported", "可读取已发现文件的原文。", implementationEvidence),
        capability("write", "supported", "可显式创建或保存授权范围内的 AGENTS.md，并进行冲突保护。", implementationEvidence),
        capability("loadVerification", "unsupported", "当前不启动宿主工具，无法确认 AGENTS.md 是否进入其上下文。", noLoadEvidence),
      ],
    },
    {
      schemaVersion: CONTRACT_SCHEMA_VERSION,
      id: "claude-code",
      displayName: "Claude Code",
      summary: "发现授权项目和用户配置中的 CLAUDE.md、SKILL.md 与直接 rules 目录下的自定义 Markdown 规则；不验证宿主加载。",
      status: "partial",
      supportedFormats: ["claude", "skill"],
      locations: [
        { scope: "repository", pattern: "CLAUDE.md、.claude/CLAUDE.md", purpose: "项目级指令" },
        { scope: "repository", pattern: ".claude/rules/*.md", purpose: "直接子文件，可保留自定义文件名；不递归发现任意 Markdown" },
        { scope: "repository", pattern: ".claude/skills/<name>/SKILL.md", purpose: "项目 Skills" },
        { scope: "user", pattern: "<Claude 配置根>/CLAUDE.md、<Claude 配置根>/rules/*.md、<Claude 配置根>/skills/**/SKILL.md", purpose: "候选为 CLAUDE_CONFIG_DIR 或 ~/.claude；须显式选择授权，rules 仅限直接子文件" },
      ],
      capabilities: [
        capability("discovery", "supported", "授权项目根支持 .claude/rules/*.md；显式选择 Claude 用户配置候选后支持 CLAUDE.md、rules/*.md、skills/**/SKILL.md。自定义规则只限 rules 直接子文件，.md 扩展名大小写不敏感；候选查询不自动授权。", [
          documentation("Claude Code 使用项目/用户 CLAUDE.md、rules、skills 等本地配置位置。", "Claude Code 官方目录文档", claudeDirectoryDocs),
          { kind: "implementation", claim: "候选由 CLAUDE_CONFIG_DIR 或 ~/.claude 解析；扫描器按授权根类型识别项目 .claude/rules/*.md 与用户配置 rules/*.md，保留实际文件名且拒绝更深层任意 Markdown。", source: "root-suggestions.ts 与 formats.ts / RuleRepository" },
        ]),
        capability("read", "supported", "可读取授权范围内已索引的 CLAUDE.md、SKILL.md 与自定义 rules/*.md。", implementationEvidence),
        capability("write", "supported", "可显式保存已发现的自定义规则并保护版本冲突；新建及同步目标只用固定文件名，不覆盖新建时已有目标。", implementationEvidence),
        capability("loadVerification", "unsupported", "当前不启动 Claude Code，也不验证某个会话实际加载了哪些规则。", noLoadEvidence),
      ],
    },
    {
      schemaVersion: CONTRACT_SCHEMA_VERSION,
      id: "agent-skills",
      displayName: "Agent Skills 标准",
      summary: "支持以 SKILL.md 为入口的 Skill 文件；目录是否被具体宿主发现取决于宿主约定。",
      status: "supported",
      supportedFormats: ["skill"],
      locations: [
        { scope: "repository", pattern: "<授权根目录>/**/SKILL.md", purpose: "Skill 说明与指令" },
        { scope: "user", pattern: "~/.agents/skills/**/SKILL.md、<Claude 配置根>/skills/**/SKILL.md", purpose: "标准用户级目录可通过候选显式授权加入" },
        { scope: "not_configured", pattern: "由宿主或插件管理的 Skill 目录", purpose: "具体安装路径因宿主和分发方式而异" },
      ],
      capabilities: [
        capability("discovery", "supported", "扫描授权项目根内的 SKILL.md；标准用户级 .agents 与 Claude 配置目录可通过候选显式授权，发现 skills/**/SKILL.md。", [
          documentation("标准 Skill 是包含必需 SKILL.md 文件的目录，亦可含可选资源。", "OpenAI Build skills 文档", skillDocs),
          { kind: "implementation", claim: "规则扫描器按 SKILL.md 文件名发现规则文档；用户级 .agents 与 Claude 配置候选显式授权后只发现各自 skills/**/SKILL.md。", source: "root-suggestions.ts 与 formats.ts / RuleRepository" },
        ]),
        capability("read", "supported", "可读取授权范围内已发现的 SKILL.md。", implementationEvidence),
        capability("write", "supported", "可显式创建或保存 SKILL.md；不代表已安装到任一具体宿主的 Skill 目录。", implementationEvidence),
        capability("loadVerification", "unsupported", "当前不启动宿主工具，不验证 Skill 是否被列出、调用或加载。", noLoadEvidence),
      ],
    },
    {
      schemaVersion: CONTRACT_SCHEMA_VERSION,
      id: "codex",
      displayName: "Codex",
      summary: "提供 .codex 与 .agents 用户目录候选，显式授权后发现全局 AGENTS.md 和 Skills；不验证宿主加载。",
      status: "partial",
      supportedFormats: ["agents", "skill"],
      locations: [
        { scope: "user", pattern: "~/.codex/AGENTS.md", purpose: ".codex 候选显式授权后的根级全局指令" },
        { scope: "repository", pattern: "<仓库路径>/**/AGENTS.md", purpose: "仓库至当前目录的指令链" },
        { scope: "repository", pattern: "<仓库路径>/.agents/skills/<name>/SKILL.md", purpose: "仓库级 Skills" },
        { scope: "user", pattern: "~/.agents/skills/**/SKILL.md", purpose: ".agents 候选显式授权后的用户级 Skills" },
      ],
      capabilities: [
        capability("discovery", "supported", "授权项目根可发现 AGENTS.md 和 SKILL.md；显式选择 ~/.codex 候选后只发现根级 AGENTS.md，选择 ~/.agents 候选后只发现 skills/**/SKILL.md。候选查询不自动授权。", [
          documentation("Codex 的指令由全局 AGENTS.md 与仓库目录链构成。", "Codex AGENTS.md 官方文档", codexDocs),
          documentation("Codex 本地 Skills 可放在仓库及用户级 .agents/skills 目录。", "OpenAI Build skills 文档", skillDocs),
          { kind: "implementation", claim: "Connector 提供 ~/.codex 与 ~/.agents 候选；按已授权候选根类型仅索引 .codex/AGENTS.md 与 .agents/skills/**/SKILL.md，未选候选不扫描。", source: "root-suggestions.ts 与 formats.ts / RuleRepository" },
        ]),
        capability("read", "supported", "可读取登记根目录中已发现的 AGENTS.md 与 SKILL.md。", implementationEvidence),
        capability("write", "supported", "可在授权范围内显式创建或保存支持的文件格式。", implementationEvidence),
        capability("loadVerification", "unsupported", "当前不会启动 Codex，也不验证其当前会话加载的指令链或 Skills。", noLoadEvidence),
      ],
    },
    domesticAdapter({
      id: "trae",
      displayName: "Trae",
      summary: "发现授权项目中的 Trae rules 和兼容指令文件；可在授权的 Trae 用户规则目录中发现 Markdown。",
      supportedFormats: ["tool-rule", "agents", "claude"],
      locations: [
        { scope: "repository", pattern: ".trae/rules/**/*.md（最多三层子目录）", purpose: "项目级 Trae 规则" },
        { scope: "user", pattern: "~/.trae-cn/user_rules/*.md", purpose: "候选目录显式授权后发现的用户规则" },
        { scope: "repository", pattern: "AGENTS.md、CLAUDE.md", purpose: "Trae 文档说明支持的兼容项目指令文件" },
      ],
      docs: [
        documentation("项目规则位于 .trae/rules，用户级规则位于 ~/.trae-cn/user_rules；项目 rules 子目录最多三层。", "TRAE 规则文档", traeDocs),
      ],
      implementationClaim: "项目 profile 发现 .trae/rules 下三层以内的 Markdown 及兼容的标准指令文件；trae-user profile 仅发现获授权根下直接子级 Markdown。候选查询只检查目录可用性，不枚举内容或自动授权。",
    }),
    domesticAdapter({
      id: "workbuddy",
      displayName: "WorkBuddy（兼容 CodeBuddy Code 配置）",
      summary: "WorkBuddy 项目配置与 CodeBuddy Code 兼容；按其配置约定发现项目规则、Skills 与 CODEBUDDY.md，并支持显式授权的用户配置目录。",
      supportedFormats: ["tool-rule", "agents", "skill"],
      locations: [
        { scope: "repository", pattern: ".codebuddy/rules/**/*.md、.codebuddy/skills/**/SKILL.md", purpose: "项目级规则与 Skills" },
        { scope: "repository", pattern: ".codebuddy/CODEBUDDY.md、CODEBUDDY.md、AGENTS.md", purpose: "项目指令文件" },
        { scope: "user", pattern: "~/.codebuddy/CODEBUDDY.md、AGENTS.md、rules/**/*.md、skills/**/SKILL.md", purpose: "候选目录显式授权后的用户级规则、Skills 与说明" },
      ],
      docs: [
        documentation("WorkBuddy 项目 .codebuddy 配置的行为与 CodeBuddy Code 一致；WorkBuddy 项目文档也明确说明兼容用户级 ~/.codebuddy。", "WorkBuddy 项目文档", workbuddyProjectDocs),
        documentation("CodeBuddy Code 配置目录文档给出 .codebuddy/rules、.codebuddy/skills、CODEBUDDY.md 以及用户级配置的具体文件约定。", "CodeBuddy Code .codebuddy 目录文档", codebuddyDirectoryDocs),
      ],
      implementationClaim: "project profile 发现 .codebuddy/rules 下 Markdown、.codebuddy/skills/**/SKILL.md 和项目指令文件；workbuddy-user profile 只发现文档列出的根级 CODEBUDDY.md、rules 下 Markdown 与 skills/**/SKILL.md。用户根须显式授权。",
    }),
    domesticAdapter({
      id: "qoder",
      displayName: "Qoder",
      summary: "发现授权项目 .qoder/rules 下的直接 Markdown 文件，以及兼容的 AGENTS.md；不推断用户级规则目录。",
      supportedFormats: ["tool-rule", "agents"],
      locations: [
        { scope: "repository", pattern: ".qoder/rules/*.md", purpose: "项目级 Qoder 自定义规则（仅直接子文件）" },
        { scope: "repository", pattern: "AGENTS.md", purpose: "Qoder 文档说明支持的项目指令文件" },
        { scope: "not_configured", pattern: "未声明用户级规则路径", purpose: "当前官方证据与实现未定义可扫描的用户级 Qoder 规则根" },
      ],
      docs: [
        documentation("Qoder 项目规则位于 .qoder/rules，并兼容 AGENTS.md 项目指令文件。", "Qoder Rules 文档", qoderRulesDocs),
      ],
      implementationClaim: "project profile 仅发现 .qoder/rules 直接子目录中的 Markdown 与授权项目根范围内的标准 AGENTS.md；没有 Qoder 用户目录候选。",
    }),
    domesticAdapter({
      id: "deepseek-harness",
      displayName: "DeepSeek Harness",
      summary: "静态发现项目及显式授权用户目录中的 Skills 与 AGENTS.md；DeepSeek Harness 的安装、执行和规则加载均不由本适配器验证。",
      supportedFormats: ["agents", "skill"],
      locations: [
        { scope: "repository", pattern: ".dsh/skills/**/SKILL.md、.agents/skills/**/SKILL.md、AGENTS.md", purpose: "项目级 DeepSeek Harness Skills 与指令" },
        { scope: "user", pattern: "~/.dsh/skills/**/SKILL.md、AGENTS.md", purpose: "候选目录显式授权后的用户级 Skills 与指令" },
      ],
      docs: [
        documentation("DeepSeek Harness Skills 文档列出项目 .dsh/skills、.agents/skills 和用户级 skills 根。", "DeepSeek Harness Skills 子系统", deepseekSkillsDocs),
        documentation("Agent instructions 文档说明 $DSH_HOME/AGENTS.md，默认用户目录为 ~/.dsh。", "DeepSeek Harness Agent Instructions", deepseekInstructionsDocs),
      ],
      implementationClaim: "project profile 发现 .dsh/skills/**/SKILL.md、.agents/skills/**/SKILL.md 及标准 AGENTS.md；deepseek-harness-user profile 仅发现已授权根级 AGENTS.md 与 skills/**/SKILL.md。Harness 执行状态仍由运行时发现报告为 unsupported。",
    }),
  ];
}

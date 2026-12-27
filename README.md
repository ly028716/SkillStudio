# SkillStudio

> 面向个人开发者的本机 Skill 效果验证工作台：支持 Windows / macOS / Linux，按需用 Codex 与/或 Claude Code 对真实任务执行对照，并保留 Diff、耗时、Token 与评价依据。

## 项目目标

SkillStudio 帮助开发者判断一份 Skill 在具体任务中是否改善 Codex 或 Claude Code 的结果。它组织案例、快照、运行与评价；真正执行任务的是本机安装的两个宿主 CLI。原有规则发现和原文编辑仍可用于准备 Skill。

新的产品主线与验收边界见[Skill 效果验证 MVP 规格](docs/superpowers/specs/2026-10-14-skill-evaluation-mvp-design.md)；Windows 本机运行及 Docker 网页部署见[本机验证说明](docs/skill-evaluation-local-mvp.md)。旧规则工作台功能记录在下文，不能替代 Skill 效果验证。

## 既有规则工作台功能

### 目标范围

- 登记本地项目根和全局规则根，发现 `SKILL.md`、`CLAUDE.md` 与 `AGENTS.md`。
- 搜索、阅读、编辑规则源文件，并在外部变更时通过版本冲突保护避免静默覆盖。
- 在本地预览三种规则格式之间的转换；用户确认后才同步到授权目标，并记录同步结果。
- 明确区分目标文件已写入与工具已加载规则。

### 当前实现

- 已有三种固定规则格式与宿主原生 Markdown 规则的本地发现、搜索、详情阅读与工具路径提示；支持项目 `.claude/rules/*.md` 与已授权 Claude 配置根 `rules/*.md` 中直接子文件的自定义名称。
- 支持在本次配对授权的根目录内创建规则、编辑原文、显式保存及检测版本冲突。
- 提供通用 AGENTS.md、Claude Code、Agent Skills、Codex，以及 Trae、WorkBuddy、Qoder、DeepSeek Harness 的适配器清单，展示支持格式、发现位置、读写状态和官方证据来源。
- 配对时可检查六个常用用户目录候选：`CLAUDE_CONFIG_DIR`（未设置或空白时为 `~/.claude`）、`~/.codex`、`~/.agents`、`~/.trae-cn/user_rules`、`~/.codebuddy`、`~/.dsh`。候选默认均未勾选；只扫描用户选中并成功授权的候选和手动项目根。
- Claude Code 与 Codex 的发现能力标记为支持，总状态仍为部分支持，宿主加载验证仍为不支持；适配器清单不代表目标工具已安装或加载规则。
- 国内工具适配器按官方文档和本地扫描实现报告受限的路径；用户级候选仍须显式勾选授权。宿主原生 Markdown 规则只支持读取和编辑已发现文件，不能新建或作为格式转换/同步目标；DeepSeek Harness 执行仍不支持。
- 可在 `SKILL.md`、`CLAUDE.md`、`AGENTS.md` 之间本地转换：先查看目标路径、只读正文、差异和映射提示，再显式确认写入。转换由 Connector 执行，不调用模型或网络。
- 确认前校验源与目标版本，目标变化时拒绝写入并要求重新预览；不提供强制覆盖。预览有效期为 5 分钟，且只能确认一次。
- 页面展示每个配对会话最近 100 条同步记录，包括源、目标、格式、状态和错误原因；持久化记录不含规则正文或标题。同步记录、会话授权和已授权根目录保存在 Connector 本机数据目录，Connector 重启后可恢复，会话过期后清除；撤销目录或目录身份变化后，涉及该目录的记录不再显示。规则扫描索引仍在内存中重建。
- 浏览器使用 HttpOnly 会话 Cookie 恢复配对状态，不把会话令牌放在页面脚本可读存储中。Docker 部署将 Connector 状态保存在命名卷；删除卷或本机状态目录会清除授权和同步历史。Cookie 丢失时可用 bootstrap 凭据重新配对并重新授权原完整目录集合；只有路径和文件系统身份都未变化时才沿用原授权和同步历史。

产品规格和发布缺口见 [MVP 规格](docs/superpowers/specs/2026-09-28-multitool-personal-rules-workbench.md)与[安全写入设计](docs/superpowers/specs/2026-09-29-rule-editing-and-safe-write-design.md)。

## 架构概览

```text
浏览器（React + TypeScript）
  ├─ 规则库、搜索与详情
  ├─ 工具适配器能力与证据
  └─ Markdown 编辑器、转换预览、显式确认与同步记录
              │ localhost HTTP
本地连接器（Node.js）
  ├─ 授权目录内的扫描、读取、创建与版本保护写入
  └─ 规则格式识别、转换、预览和目标版本保护写入
              │
用户明确登记的本地规则根目录
```

## 安全与数据原则

- 连接器只绑定 `127.0.0.1`，不提供远程访问。
- Web 会话通过短时、一次性的 bootstrap 凭据配对；配对后用 HttpOnly、SameSite=Strict Cookie 恢复会话。Connector 状态文件只保存会话令牌的哈希值。
- 只访问用户显式注册的目录；拒绝目录穿越与符号链接越界。
- 路径建议不自动授权：候选查询需有效 bootstrap 凭据，只检查目录状态，不枚举内容；不可用候选不能选择。手动项目根仍可输入，未知/重复候选 ID、不可用路径或不同路径的嵌套重叠使整次配对失败且不留下部分授权；相同规范路径去重。
- 自定义 Claude Rules 仅在项目 `.claude/rules/*.md` 或已选 Claude 配置根 `rules/*.md` 的直接子文件中发现，`.md` 扩展名大小写不敏感；普通 Markdown 和更深层自定义 Markdown 不进入索引。已发现文件可读取、编辑并进行版本冲突保护。
- 创建仅使用固定文件名；目标已存在时拒绝覆盖。
- 保存基于内容版本，检测外部变更并保留用户草稿。
- 文件写入在授权根目录内进行；更新现有目标时使用同目录临时文件替换，新目标经硬链接发布。
- 同步确认只接受 `previewId`，目标路径和正文取自 Connector 保存的预览；生成的 UTF-8 正文不超过现行 1 MiB 规则上限。
- 可移植 Node 文件系统 API 无法完全排除外部进程并发换掉父目录链接，或最后一次版本比较到 `rename` 之间的竞态。新目标通过硬链接发布；文件系统不支持时拒绝写入。临时硬链接清理失败时可能留下一个正文副本，返回结果仍准确报告已发布目标。
- “目标文件已写入”只表示磁盘写入成功，不证明目标工具已发现或加载规则。

## 计划中的技术栈

| 模块 | 选择 |
| --- | --- |
| 前端 | React、TypeScript |
| 本地连接器 | Node.js、TypeScript |
| 通信 | localhost HTTP API |
| 规则数据 | 用户授权的本地文件系统；扫描索引保存在连接器内存，会话授权和同步历史持久化在 Connector 数据目录 |

## 后续迭代

1. 在真实宿主安装中验证规则是否被加载，并按实测结果调整适配器状态。
2. 评估更严格的并发文件系统保护与宿主加载验证。

## 本地开发

开发命令、安全边界和配对方式见[开发说明](docs/development.md)。早期 Harness 能力基线仍可在 [ADR 0001](docs/decisions/0001-harness-capability-baseline.md) 查阅；它不代表当前规则库具有运行宿主或验证规则加载的能力。

Docker Desktop 本地部署见[Docker 部署说明](docs/deployment-docker.md)。

## 快速开始

本地开发需要 Node.js `>=22.12.0 <26` 和 npm：

```powershell
npm ci
npm run dev
```

一个终端会启动 Web 与 Connector 并打印一次性配对 token 以及带 `#bootstrap=` 哈希的 Quick pair URL（也可运行 `npm run dev -- --open` 自动打开浏览器）。打开后在 60 秒内完成目录勾选授权。

如需在终端或 CI 中批量回归评测（支持自动触发正/负例、多轮 `pass@k` / `pass^k` 与静态 HTML 报告）：

```powershell
npm run cli -- init
npm run cli -- validate skill-eval.yaml
npm run cli -- run skill-eval.yaml --output ./eval-out --fail-on regression
```

Windows Docker Desktop 用户可在仓库根目录运行 `.\deploy\install.ps1`。脚本会初始化 `.env`、拉取 GHCR 镜像（未发布或不可用时从本地源码构建），并打印访问地址和配对 token。安装细节、升级及数据保留说明见[部署文档](docs/deployment-docker.md)。

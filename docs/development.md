# 本地开发说明

SkillStudio 提供本地规则发现、阅读、创建、显式编辑，以及三格式转换预览、确认同步和会话内同步记录，并展示工具适配器声明及证据来源。规则文件只保存在用户登记的目录中。

## 前置条件

在仓库根目录使用 Node.js 25 和 npm。无需安装或登录任何 AI Coding 工具即可启动规则库。

## 安装与构建

```powershell
npm install
npm run typecheck
npm run build
```

项目测试命令为 `npm run test`。

## 启动本地界面

Connector 使用一次性的 bootstrap token 配对。启动 Connector 前，在同一终端设置 token；60 秒内在规则库页面输入相同值并登记一个或多个授权根目录。

```powershell
$env:SKILLSTUDIO_BOOTSTRAP_TOKEN = "请替换为本机随机长字符串"
npm run dev:connector
```

在另一个终端启动 Web：

```powershell
npm run dev:web
```

Connector 只监听 `http://127.0.0.1:4317`。配对成功后，bootstrap token 只能使用一次；会话令牌只存在于当前页面内存。Connector 重启或页面刷新后需要重新启动并配对。

返回规则库页面时，仍有效的页面内存会话可恢复规则与本次 Connector 进程内的同步记录。

## 标准目录候选与授权

输入 bootstrap token 后点击“检查常见规则目录”。`POST /api/root-suggestions` 使用 bootstrap Bearer 凭据，只检查候选是否为可用的真实目录，不枚举或读取其中内容，也不消费 token。页面显示可用/不可用状态，所有候选默认均未勾选，不可用目录不能选择。

| 候选 ID | 根目录 | 选择并成功配对后的扫描范围 |
| --- | --- | --- |
| `claude-config` | `CLAUDE_CONFIG_DIR`；未设置或空白时为 `~/.claude` | 根级 `CLAUDE.md`、直接子文件 `rules/*.md`、`skills/**/SKILL.md` |
| `codex-config` | `~/.codex` | 仅根级 `AGENTS.md` |
| `agent-skills` | `~/.agents` | 仅 `skills/**/SKILL.md` |
| `trae-user-rules` | `~/.trae-cn/user_rules` | 直接子级 Markdown 文件 |
| `workbuddy-config` | `~/.codebuddy` | `CODEBUDDY.md`、`AGENTS.md`、`rules/**/*.md`、`skills/**/SKILL.md` |
| `deepseek-harness-config` | `~/.dsh` | 根级 `AGENTS.md`、`skills/**/SKILL.md` |

`~` 表示 Connector 所在系统的用户主目录。`CLAUDE_CONFIG_DIR` 在 Connector 启动时解析并在该进程内保持稳定；相对值按启动工作目录解析。需要覆盖时，在启动 Connector 前设置 `$env:CLAUDE_CONFIG_DIR`。

手动项目根输入继续兼容，使用通用 `SKILL.md`、`CLAUDE.md`、`AGENTS.md` 发现并额外识别 `.claude/rules/*.md`、`.trae/rules/**/*.md`、`.codebuddy/rules/**/*.md`、`.codebuddy/skills/**/SKILL.md`、`.codebuddy/CODEBUDDY.md`、`.qoder/rules/*.md`、`.dsh/skills/**/SKILL.md` 和 `.agents/skills/**/SKILL.md`。Trae 规则最多支持三层子目录，Qoder 规则只支持直接子文件。配对提交 `roots` 与选中的 `suggestionIds`，候选路径由 Connector 解析；路径建议不自动授权，未选候选不扫描。相同规范路径只登记一次，选中候选的扫描范围优先；未知/重复候选 ID、失效候选或不同路径的嵌套重叠使整个配对失败且不留下部分授权。重叠时应选择父根或子候选中的一个。

自定义 Claude Rule 只允许上述 `.claude/rules/*.md` 或 `rules/*.md` 的直接子文件，`.md` 扩展名大小写不敏感并保留磁盘实际文件名；普通 Markdown 和更深层自定义 Markdown 不进入索引。已有精确标准文件名按各授权根的发现范围分类。已发现自定义规则可读取、显式保存并进行版本冲突保护，也可作为转换源；新建和同步目标仍只用三个固定文件名。

## 规则文件创建与保存

- 页面只能对本次会话登记的规则根目录执行创建与保存。
- 新建时选择 `SKILL.md`、`CLAUDE.md` 或 `AGENTS.md`，并使用根目录内的相对目录；已有目标拒绝覆盖。
- 保存需要显式点击。Connector 比较 `baseVersion`，发现磁盘文件变化时返回冲突，前端保留草稿并允许重新载入磁盘内容或复制草稿。
- 规则正文最大 1 MiB。Connector 对目录、真实路径和符号链接进行检查，写入时使用同目录临时文件替换。
- “已保存”仅说明源文件已写入，不代表任何工具已加载或使用该规则。

## 转换、同步与记录

- 选择源规则后点击“转换 / 同步”，在本次配对授权的根目录内选目标目录及 `SKILL.md`、`CLAUDE.md` 或 `AGENTS.md` 格式。转为 Skill 时需填写名称和描述。转换在本地 Connector 完成，不调用模型或网络。
- 点击“生成预览”查看目标绝对路径、源和目标版本、只读输出、行级差异及映射提示。生成预览和取消都不会写入。预览有效期 5 分钟，只可确认一次；确认请求只提交 `previewId`，不接受浏览器提供的任意目标正文或路径。
- 确认时重新检查源与目标版本；目标变化时拒绝写入，需重新预览。没有强制覆盖选项。输出的 UTF-8 大小不超过现行 1 MiB 规则上限。
- “最近同步记录”按时间展示本次配对会话最近 100 条的源、目标、格式、状态和错误原因，不包含正文。记录仅存于 Connector 内存，重启后丢失。
- 确认结果“目标文件已写入”仅说明磁盘目标已发布；未验证目标工具是否发现或加载规则。

## 工具适配器与证据

- `GET /api/adapters` 返回静态适配器清单，不需要配对规则会话。
- 清单覆盖通用 `AGENTS.md`、Claude Code、Agent Skills、Codex、Trae、WorkBuddy、Qoder 与 DeepSeek Harness；每项能力按发现、读取、写入和宿主加载验证分别标记，并附证据来源。
- 官方文档证据描述宿主公开约定；“当前实现”证据描述 SkillStudio 的扫描与写入边界。两者都不表示当前机器已安装该工具或特定会话已加载规则。
- Claude Code 与 Codex 的 `discovery` 为 `supported`，总状态为 `partial`，`loadVerification` 为 `unsupported`。发现说明分别列出项目与已授权候选的范围；Agent Skills 的标准用户级目录也可通过候选授权加入。
- Trae、WorkBuddy、Qoder 和 DeepSeek Harness 的发现范围仅限上文列明的路径；WorkBuddy 路径依据其 CodeBuddy 配置约定。Qoder 不声明用户级规则路径。
- `tool-rule` 表示保留原文件名的宿主原生 Markdown 规则。它们仅能读取和编辑已发现文件，不能新建或作为格式转换/同步目标。
- DeepSeek Harness 的规则路径支持不表示其宿主已安装、已执行或加载了 Skills；运行时执行发现继续标记为 `unsupported`。

## 安全边界

- Connector 仅绑定回环地址 `127.0.0.1`，不提供远程监听。
- 连接器会话、规则根目录索引保存在内存；重启后不会恢复授权状态。
- 连接器只操作本次会话显式登记的根目录，不访问其他规则文件。
- 不提供规则执行、宿主加载验证或云端存储。
- 同步新目标使用硬链接发布；文件系统不支持硬链接时失败关闭。临时硬链接清理失败可能留下一个目标正文副本，返回记录仍准确报告已发布目标。
- 基于可移植 Node 文件系统 API，外部进程并发替换父目录链接，以及最后一次目标版本比较到 `rename` 之间，仍存在残余竞态；不保证对抗性并发下绝对安全。
- 早期 Harness 发现基线见 [ADR 0001](decisions/0001-harness-capability-baseline.md)；该能力状态不证明工具已加载规则。

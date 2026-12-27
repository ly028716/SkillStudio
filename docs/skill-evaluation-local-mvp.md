# Skill 效果验证 MVP：本机运行

本版工作台使用浏览器组织案例，由本机 Connector（支持 Windows / macOS / Linux）调用已安装的 Codex CLI 与 Claude Code CLI。用户可按需选择**单宿主（2 组对照）**或**双宿主（4 组对照）**执行：每组使用同一固定项目快照的独立副本。启动前页面会显示宿主版本、隔离条件、权限、超时以及可能发生的模型费用。

## 启动

1. 在本机安装并登录 `codex` 与/或 `claude`，确保所选宿主 CLI 的 `--version` 可用。
2. 推荐直接运行 `npm run dev`（或 `npm run dev -- --open` 自动打开浏览器）。终端会打印一次性 Bootstrap Token 以及带 `#bootstrap=` 哈希的 **Quick pair URL**。
3. 也可分开启动：设置 `SKILLSTUDIO_BOOTSTRAP_TOKEN` 后运行 `npm run dev:connector`（监听 `127.0.0.1:4317`），再运行 `npm run dev:web`（`http://127.0.0.1:5173`）或 `docker compose -f compose.native.yaml up -d --build`（`http://127.0.0.1:8080`）。后一种组合只将网页放进 Docker，Connector 仍在本机运行。不要用旧 `compose.yaml` 里的容器 Connector 进行本机宿主验证。
4. 打开 Quick pair URL（或在“Skill 效果验证”首页粘贴 token），勾选常用目录或手动填写包含 `SKILL.md` 的绝对路径并完成配对。地址栏中的 `#bootstrap=` 会在读取后立即清除，仍由用户显式勾选授权目录。

案例只需为所勾选的宿主填写当前账号可用的模型标识；输入框提供常用选项并支持自由输入。

数据默认保存在用户目录的 `.skillstudio/data`（Windows 为 `%USERPROFILE%\.skillstudio\data`），可用 `SKILLSTUDIO_DATA_DIR` 指向其他本机目录。案例及运行记录写入 `evaluation-state.json`，快照与日志保存在 `evaluation/` 下。运行完成后可在结果页点击“删除记录并清理副本”释放磁盘空间。

## 可比性边界

- 预检会检查所选宿主 CLI 的版本和登录状态，并阻止同名项目 Skill、Codex 用户级 Skill 与 Claude Code 个人 Skill 冲突（提示临时移出/改名恢复方式）。Claude Code 两组都指定项目设置源。
- 启动前只读计算源目录摘要并与预检结果比对，不再重复拷贝第二份完整快照。
- 目标 Skill 被复制到测试副本的宿主原生项目目录；其正文不会拼进普通任务提示词。启用组通过宿主的 `$skill-name` 或 `/skill-name` 入口调用。
- 日志中没有观察到宿主读取或调用目标 Skill 时，该宿主的配对会显示“对照无效”。即使所有进程均退出成功，也不会自动声称 Skill 有效。
- 自动检查支持最终回答文本、测试副本文件及指定命令；命令参数支持普通空格参数或 JSON 数组，且保留退出码与截断后的输出/报错摘要。
- 支持**显式调用**（`$skill` / `/skill`）与**自动触发**（不加前缀，区分正例命中 / 漏触发与负例正确忽略 / 误触发）两种模式。
- 支持 **1–10 轮重复运行（`trials`）**，输出 `pass@k`（至少 1 轮全过）、`pass^k`（全部轮次全过）、基线/Skill 全过率、平均耗时与平均 Tokens，并支持按轮次切换查看回答、日志、Diff 与人工评价。
- 结果页展示每组运行的耗时、Token/费用遥测（当宿主事件上报时）以及可展开的文件 Diff 视图；人工检查按宿主、条件、轮次与检查项独立保存备注和证据引用。
- 运行时可取消单组或整个运行组。失败后可从相同案例重新预检并创建新运行组；旧证据不会覆盖。运行中关闭页面后可从概览继续查看；Connector 重启会将未完成的组标为中断，不会自动重跑。

## 声明式 CLI 与 CI 质量门禁

除浏览器工作台外，SkillStudio 提供零外部依赖的声明式评测 CLI（支持 `skill-eval.yaml` / `skill-eval.yml` / `skill-eval.json`）：

```powershell
# 1. 生成声明式配置模板
npm run cli -- init

# 2. 校验配置、SKILL.md frontmatter 与源目录快照边界
npm run cli -- validate skill-eval.yaml

# 3. 预检（或 --dry-run 查看执行矩阵）
npm run cli -- preflight skill-eval.yaml --json

# 4. 执行评测并输出 report.json / report.html（CI 门禁退出码）
npm run cli -- run skill-eval.yaml --output ./eval-out --fail-on regression
```

构建后也可直接运行 `node apps/connector/dist/cli/index.js --help`。`--fail-on` 支持 `none`、`regression`（默认，检测到检查项退步或自动触发未达预期时返回退出码 1）、`invalid`（含对照无效）与 `failure`（含任一执行失败或 Skill 检查失败）。

## 限制

- CLI 必须能从 `PATH` 找到本机可执行文件；Windows 常见 npm `.cmd` 安装路径会自动解析到对应的原生程序或 JS 入口，macOS / Linux 兼容软链接可执行文件。
- 项目快照最多 3000 个文件和 100 MiB，单文件最多 20 MiB；忽略项目根部 `.git` 与 `node_modules`。Skill 快照最多 300 个文件和 20 MiB，单文件最多 5 MiB。符号链接与目录联接会拒绝，避免越界读取。
- Claude Code 默认在受限模式下只开放文件读取与编辑相关工具；如需执行测试/构建命令，可在案例中显式勾选“允许 Claude Code 使用 Bash 终端工具”（仅用于受信任的测试项目）。
- 验证命令由本机直接启动，工作目录设为测试副本；它不是操作系统级沙箱。只配置自己信任的命令和参数，不要让命令引用原项目绝对路径。
- 原始事件与 Diff 可能包含不可信文本，工作台只作为文本显示。请勿把结果页中的模型输出当作工作台指令。

# Skill 效果验证 MVP：本机运行

本版工作台使用浏览器组织案例，由 Windows 本机 Connector 调用已安装的 Codex CLI 与 Claude Code CLI。一次运行组依次执行 Codex 基线、Codex + Skill、Claude Code 基线、Claude Code + Skill；四次使用同一固定项目快照的独立副本。启动前页面会显示宿主版本、隔离条件、权限、超时以及可能发生的模型费用。

## 启动

1. 在 Windows 本机安装并登录 `codex` 与 `claude`，确保 `codex --version` 和 `claude --version` 可用。
2. 在项目目录设置 `SKILLSTUDIO_BOOTSTRAP_TOKEN` 为自己生成的随机值，然后运行 `npm run dev:connector`。Connector 默认只监听 `127.0.0.1:4317`。
3. 网页可运行 `npm run dev:web`，打开 `http://127.0.0.1:5173`；也可运行 `docker compose -f compose.native.yaml up -d --build`，打开 `http://127.0.0.1:8080`。后一种组合只将网页放进 Docker，Connector 仍在 Windows 本机。不要用旧 `compose.yaml` 里的容器 Connector 进行本机宿主验证。
4. 在“规则库”用 bootstrap token 配对，授权包含 `SKILL.md` 的本地目录并扫描。返回“Skill 效果验证”，选择 Skill、创建案例、预检，再确认启动。

案例需要分别填写当前账号可用的 Codex 与 Claude Code 模型标识。每个宿主的基线和 Skill 组会显式使用同一个标识；如果标识不可用，宿主会失败，结果显示证据不足。

数据默认保存在 `%USERPROFILE%\.skillstudio\data`，可用 `SKILLSTUDIO_DATA_DIR` 指向其他本机目录。案例及运行记录写入 `evaluation-state.json`，快照与日志保存在 `evaluation/` 下。该目录可能包含原项目内容、Skill 与宿主输出，应仅由本机用户访问。

## 可比性边界

- 预检会检查 CLI 版本和登录状态，并阻止同名项目 Skill、Codex 用户级 Skill 与 Claude Code 个人 Skill 冲突。Claude Code 两组都指定项目设置源。
- 目标 Skill 被复制到测试副本的宿主原生项目目录；其正文不会拼进普通任务提示词。启用组通过宿主的 `$skill-name` 或 `/skill-name` 入口调用。
- 日志中没有观察到宿主读取或调用目标 Skill 时，该宿主的配对会显示“对照无效”。即使四个进程均退出成功，也不会自动声称 Skill 有效。
- 自动检查支持最终回答文本、测试副本文件及指定命令；“最终回答包含文本”只能证明出现了该文本，语义质量仍需人工评价。
- 当前固定传给 CLI 的模型标识，但无法固定供应商服务端的具体模型修订和非确定性；同一案例的四次运行不是统计重复。
- 运行时可取消单组或整个运行组。失败后可从相同案例重新预检并创建新运行组；旧证据不会覆盖。运行中关闭页面后可从概览继续查看；Connector 重启会将未完成的组标为中断，不会自动重跑。
- 人工检查对基线和启用 Skill 两组分别填写，允许留空；自动检查的依据和标准错误可在结果页查看。

## 限制

- 本机执行目前只支持 Windows。CLI 必须能从 `PATH` 找到本机可执行文件；常见 npm 安装路径会解析到对应的原生程序或 JS 入口。
- 项目快照最多 3000 个文件和 100 MiB，单文件最多 20 MiB；忽略项目根部 `.git` 与 `node_modules`。Skill 快照最多 300 个文件和 20 MiB，单文件最多 5 MiB。符号链接与目录联接会拒绝，避免越界读取。
- Claude Code 在受限模式下运行，只开放文件读取与编辑相关工具；需要额外命令执行能力的任务目前可能无法在 Claude Code 组完成。可以在案例结束后对测试副本运行明确设置的验证命令。
- 验证命令由本机直接启动，工作目录设为测试副本；它不是操作系统级沙箱。只配置自己信任的命令和参数，不要让命令引用原项目绝对路径。
- 原始事件可能包含不可信文本，工作台只作为文本显示。请勿把结果页中的模型输出当作工作台指令。

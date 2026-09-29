# 本地开发说明

SkillStudio 当前提供本地规则发现、阅读、创建与显式编辑，并展示工具适配器声明及证据来源。规则文件只保存在用户登记的目录中；跨工具转换、同步与同步记录尚未实现。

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

## 规则文件创建与保存

- 页面只能对本次会话登记的规则根目录执行创建与保存。
- 新建时选择 `SKILL.md`、`CLAUDE.md` 或 `AGENTS.md`，并使用根目录内的相对目录；已有目标拒绝覆盖。
- 保存需要显式点击。Connector 比较 `baseVersion`，发现磁盘文件变化时返回冲突，前端保留草稿并允许重新载入磁盘内容或复制草稿。
- 规则正文最大 1 MiB。Connector 对目录、真实路径和符号链接进行检查，写入时使用同目录临时文件替换。
- “已保存”仅说明源文件已写入，不代表任何工具已加载或使用该规则。

## 工具适配器与证据

- `GET /api/adapters` 返回静态适配器清单，不需要配对规则会话。
- 清单覆盖通用 `AGENTS.md`、Claude Code、Agent Skills 与 Codex；每项能力按发现、读取、写入和宿主加载验证分别标记，并附证据来源。
- 官方文档证据描述宿主公开约定；“当前实现”证据描述 SkillStudio 的扫描与写入边界。两者都不表示当前机器已安装该工具或特定会话已加载规则。
- Claude Code 的 `CLAUDE.md` 与 `SKILL.md` 可在授权根目录内扫描；任意名称的 `.claude/rules/*.md` 尚未进入索引。用户级目录只有被显式登记为根目录后才会扫描。
- 国内工具尚未选型，因此显示待验证，不声明支持。

## 安全边界

- Connector 仅绑定回环地址 `127.0.0.1`，不提供远程监听。
- 连接器会话、规则根目录索引保存在内存；重启后不会恢复授权状态。
- 连接器只操作本次会话显式登记的根目录，不访问其他规则文件。
- 不提供规则执行、格式转换、跨工具同步或云端存储。
- 早期 Harness 发现基线见 [ADR 0001](decisions/0001-harness-capability-baseline.md)；该能力状态不证明工具已加载规则。

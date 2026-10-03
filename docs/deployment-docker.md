# Docker Desktop 本地部署

Docker Compose 在本机启动 Web 页面和 Connector。页面端口只绑定到 `127.0.0.1`；Connector 仅在 Compose 内部网络可见。Connector 容器挂载当前项目及 Claude、Codex、Agent Skills、Trae、WorkBuddy 和 DeepSeek Harness 用户配置目录，仍需在页面中明确勾选规则目录才会扫描。

## Windows PowerShell

在仓库根目录运行：

```powershell
$token = [Convert]::ToHexString([Security.Cryptography.RandomNumberGenerator]::GetBytes(32)).ToLowerInvariant()
$hostHome = $env:USERPROFILE -replace '\\', '/'
@"
SKILLSTUDIO_HOST_HOME=$hostHome
SKILLSTUDIO_BOOTSTRAP_TOKEN=$token
SKILLSTUDIO_WEB_PORT=8080
"@ | Set-Content -Encoding ascii .env

docker compose up --build -d
docker compose ps
```

打开 <http://localhost:8080>。配对时将 `.env` 中的 `SKILLSTUDIO_BOOTSTRAP_TOKEN` 输入页面。`.env` 已被 Git 忽略，切勿分享其中的 token。

停止服务但保留授权和同步历史：

```powershell
docker compose down
```

Connector 会话授权、已授权根目录配置和最近 100 条同步结果保存在 Compose 命名卷 `skillstudio-data` 中。普通容器重建或 `docker compose down` 不会删除该卷，因此 Connector 重启后浏览器会尝试恢复已配对会话。根目录恢复时会重新核对原路径和文件系统身份；路径不可用或目录已被替换时，该根不会恢复授权，需要修正挂载后重新配对。

如果浏览器 Cookie 被清除或会话显示未授权，保留 `.env` 中的 bootstrap token，并重启 Connector 以重新打开一次 60 秒配对窗口：

```powershell
docker compose restart connector
```

在页面中输入同一个 token，重新选择此前授权的全部目录后配对。Connector 仅在每个目录规范路径和文件系统身份均与已保存授权一致时复用原 root/session ID；成功后会签发新 Cookie，原 Cookie 失效，同步历史继续保留。目录身份变化时不会继承原授权；若替换发生在 Connector 停止期间，启动时会清理无法验证的授权及关联历史，之后重新选择该路径会作为新授权开始，不恢复旧历史。

首次升级到带持久化状态的版本时，旧容器内存里的授权和历史无法迁移，升级后请重新配对一次。后续部署请保留 `.env` 中的 bootstrap token；若遗失或更换 token，需要更新配置并重新配对。

如需彻底清除 Connector 保存的会话授权与同步历史，可运行：

```powershell
docker compose down -v
```

该命令会删除 Compose 命名卷 `skillstudio-data`；下次启动会创建空状态并要求重新配对。它不会删除主机上的规则文件。

默认将主机 `%USERPROFILE%\.claude`、`.codex`、`.agents`、`.trae-cn`、`.codebuddy` 和 `.dsh` 分别挂载到 Connector 容器对应的 `/root/...` 路径；当前项目目录挂载到 `/workspace`。Trae 用户规则建议位置为 `%USERPROFILE%\.trae-cn\user_rules`，WorkBuddy 用户配置位于 `%USERPROFILE%\.codebuddy`，DeepSeek Harness 用户配置位于 `%USERPROFILE%\.dsh`。Qoder 当前仅扫描项目内 `.qoder\rules\*.md`，不建议或扫描全局目录。规则文件保存在这些主机目录中。要换 UI 端口，修改 `.env` 中的 `SKILLSTUDIO_WEB_PORT` 后重新运行 `docker compose up -d`。

如果任一宿主配置目录尚不存在，先在主机创建对应目录，再启动 Compose。Docker Desktop 必须允许访问项目盘和用户配置目录。候选目录只会在用户明确勾选授权后读取；候选发现阶段仅检查目录是否存在，不枚举其内容。同步预览仍只保存在内存中，5 分钟过期且只能确认一次；重启不会恢复未确认的预览。持久化数据位于容器内 `/var/lib/skillstudio`，由 Docker 命名卷管理，不包含规则正文或标题。

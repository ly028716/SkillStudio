# Docker Desktop 本地部署

Docker Compose 在本机启动 Web 页面和 Connector。页面端口只绑定到 `127.0.0.1`；Connector 仅在 Compose 内部网络可见。Connector 容器挂载当前项目及 Claude、Codex、Agent Skills 用户配置目录，仍需在页面中明确勾选规则目录才会扫描。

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

停止服务：

```powershell
docker compose down
```

默认将主机 `%USERPROFILE%\.claude`、`.codex` 和 `.agents` 分别挂载到 Connector 容器的 `/root/.claude`、`/root/.codex` 和 `/root/.agents`；当前项目目录挂载到 `/workspace`。规则文件保存在这些主机目录中。要换 UI 端口，修改 `.env` 中的 `SKILLSTUDIO_WEB_PORT` 后重新运行 `docker compose up -d`。

如果任一宿主配置目录尚不存在，先在主机创建对应目录，再启动 Compose。Docker Desktop 必须允许访问项目盘和用户配置目录。Connector 的 bootstrap token 每次部署由本机生成并保存在被忽略的 `.env` 文件中；重建 `.env` 会更换 token，已有会话也会在容器重启后失效。

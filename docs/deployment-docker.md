# Docker Desktop 部署与镜像分发

Docker Compose 启动 Web 与 Connector。浏览器端口仅绑定本机回环地址；Connector 只加入 Compose 内部网络。规则文件保存在主机授权目录，配对授权与同步历史保存在 Docker 命名卷。

两个容器默认不会随 Docker Engine 自动重启。安装后可在 Docker Desktop 手动启动 `skillstudio` 项目；也可在仓库根目录运行 `docker compose up -d`。关闭项目使用 `docker compose down`。

## Windows 一键安装

确保 Docker Desktop 显示 **Engine running**，在仓库根目录运行：

```powershell
.\deploy\install.ps1
```

脚本首次运行会生成 `.env` 和随机 bootstrap token，尝试拉取 GHCR 上的 `edge` 镜像；镜像暂不可用时会自动从当前源码构建。启动完成后脚本打印 Web 地址和配对 token。打开打印的地址，在 Connector 启动后 60 秒内输入该 token，并只勾选确实需要的规则目录。重复运行脚本时，如果 Connector 容器未重建，脚本会重启它以重新打开配对窗口。

如需强制使用本地源码构建：

```powershell
.\deploy\install.ps1 -Build
```

`.env` 保存主机目录、端口和 bootstrap token，不会提交到 Git。保留此文件以便重启后重新配对；不要分享 token。安装后可用以下命令检查状态和日志：

```powershell
docker compose ps
docker compose logs -f connector web
```

## 镜像发布与升级

GitHub Actions 在 `main` 上安装依赖、执行类型检查、应用构建及两个 Docker target 构建；全部成功后把 `connector` 与 `web` 镜像发布到 `ghcr.io/ly028716/skillstudio-connector` 和 `ghcr.io/ly028716/skillstudio-web`。`main` 推送生成 `edge` 标签；形如 `v1.2.3` 的 Git 标签生成版本标签和 `latest`。镜像构建支持 `linux/amd64` 与 `linux/arm64`。

GHCR 新建的软件包默认可见性可能不是公开。若希望未登录的 Docker Desktop 用户直接拉取镜像，请在 GitHub 仓库的 **Packages** 中把这两个镜像包设为 Public；私有包用户需先执行 `docker login ghcr.io`。`install.ps1` 遇到拉取失败会尝试本地构建，因此从仓库源码安装仍可继续。

在仓库源码目录执行 `git pull` 更新后，再运行 `.\deploy\install.ps1`；它会先拉取当前 `.env` 指定的镜像标签，再启动更新后的容器。也可以在 `.env` 中设置 `SKILLSTUDIO_IMAGE_TAG=v1.2.3` 固定版本。修改 `.env` 后，Compose 需要重建 Connector 容器才能读取新环境变量：

```powershell
docker compose up -d --force-recreate connector
```

## 授权目录和数据保留

`.env` 中 `SKILLSTUDIO_HOST_HOME` 默认由安装脚本设置为 `%USERPROFILE%`。Connector 把该主机目录下的 `.claude`、`.codex`、`.agents`、`.trae-cn`、`.codebuddy` 和 `.dsh` 挂载到容器内；当前项目目录挂载到 `/workspace`。Trae 用户规则建议位置为 `%USERPROFILE%\.trae-cn\user_rules`，WorkBuddy 配置位于 `%USERPROFILE%\.codebuddy`，DeepSeek Harness 配置位于 `%USERPROFILE%\.dsh`。Qoder 当前只扫描项目内 `.qoder\rules\*.md`。

Docker Desktop 必须能访问仓库所在磁盘和 `SKILLSTUDIO_HOST_HOME`。规则候选只检查目录是否存在，只有用户在页面明确勾选并配对后才扫描。若宿主配置目录尚不存在，Compose 的 bind mount 会创建空目录；目录可在候选中显示为可用，但只有用户明确授权后才会扫描。

Connector 的会话摘要、根目录身份和每个配对会话最近 100 条同步记录存放在命名卷 `skillstudio-data` 的 `/var/lib/skillstudio`。持久化记录不含规则正文或标题，会话过期后连同记录清除。规则正文不复制到该卷。`docker compose down` 或容器重建保留授权和历史；根目录重启恢复时必须匹配原规范路径及文件系统身份。暂时不可用的根目录不会进入活动授权，但其待复验记录和历史会保留；撤销目录时相关记录不再显示，路径被替换或目录身份改变时相关授权与历史会被清除。Cookie 丢失后，重新配对必须授权原完整目录集合且每个路径的文件系统身份一致，才可恢复原历史。删除 `skillstudio-data` 卷会清除授权和同步历史。

浏览器 Cookie 被清除后，保留 `.env` 中的 token，重启 Connector 并重新选择之前完整的根目录集合：

```powershell
docker compose restart connector
```

若更换了 `.env` 中的 token，用 `docker compose up -d --force-recreate connector` 让容器读取新值。目录身份不匹配时不会继承原授权或历史，需要作为新目录重新配对。

停止但保留数据：

```powershell
docker compose down
```

彻底清除授权及同步历史：

```powershell
docker compose down -v
```

`down -v` 会删除 `skillstudio-data`；规则文件仍保留在主机目录。更换 Web 端口只需修改 `.env` 中的 `SKILLSTUDIO_WEB_PORT`，再运行 `docker compose up -d`。

## 故障排查

- `Docker CLI is not installed`：安装 Docker Desktop，确认 `docker --version` 可用。
- Docker Engine 未运行：启动 Docker Desktop，等待 **Engine running** 后重试。
- 页面无法打开：查看 `docker compose ps` 与 `docker compose logs -f web`；端口冲突时修改 `SKILLSTUDIO_WEB_PORT`。
- 页面无法连接 Connector：查看 `docker compose logs -f connector`；`web` 会等待 Connector 健康检查通过后再启动。
- 宿主目录候选不可用：检查 `.env` 的 `SKILLSTUDIO_HOST_HOME`，以及 Docker Desktop 对该磁盘的访问权限。
- 拉取 GHCR 失败：确认包是公开的，或 `docker login ghcr.io`；从仓库源码运行 `.\deploy\install.ps1 -Build` 可跳过预构建镜像。

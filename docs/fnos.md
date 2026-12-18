# 飞牛 NAS 部署指南：从下载源码到播放第一首歌

**第一次安装**看[新装步骤](#install)。**以前装过，已有账号、歌单或缓存**请直接看[旧版升级](#upgrade)，不要拿新装模板覆盖原设置。遇到问题看[排查表](#trouble)。

NAS 负责保存音乐和安排播放顺序。**声音从打开播放页的手机或电脑出来**，音箱接这台设备，不需要接 NAS。同事用自己的手机点歌。先用一首有权播放的本地 MP3 测通，再配置在线音源。

<a id="folders"></a>
## 一、先看懂这几个文件夹

下面是一台飞牛的例子。`/vol3/1000/WWW` 是这台机器上的父目录，不是所有飞牛都有。打开飞牛文件管理器，找到你要使用的文件夹，从属性或路径信息中核对实际位置。也可以在该文件夹打开终端，输入 `pwd` 查看完整路径。**不要照抄别人的磁盘号、用户名或数字。** 如果 `WWW` 已对外提供静态网站，请另选不对外共享的私有目录。

```text
/vol3/1000/WWW/                  ← 示例父目录
├── jukebox/                     ← 程序目录，在这里执行部署命令
│   ├── docker-compose.yml       ← 看见这个文件才算进对目录
│   ├── Dockerfile、Dockerfile.qq、.dockerignore
│   ├── server.js、src/、admin/、public/
│   ├── .env.example             ← 项目附带的模板
│   ├── .env                     ← 你自己的设置，升级保留
│   ├── jukebox-data/            ← 账号、歌单、数据库、品牌和缓存，升级保留
│   └── qq-data/                 ← QQ 设备及登录数据，升级保留
├── Music/                       ← 已有歌曲，例：Music/歌手/歌曲.flac
└── MusicArchive/                ← 新归档歌曲，可以先为空
```

**挂载**就是让容器用另一个名字访问飞牛上的文件夹，不会自动复制、搬家或备份。下表左右两列是同一份文件，左边是飞牛看到的位置，右边是程序看到的位置。

| 飞牛上的目录 | 配置方式 | 容器内名字 | 需要的权限 |
|---|---|---|---|
| `/vol3/1000/WWW/Music` | `MUSIC_DIR` | `/music` | 读文件、进入子目录；程序只读 |
| `/vol3/1000/WWW/MusicArchive` | `ARCHIVE_DIR` | `/downloads` | 读写、创建和删除临时文件 |
| `jukebox/jukebox-data` | 随项目目录，无需填 | `/app/data` | 读写，含已有数据库及缓存文件 |
| `jukebox/qq-data` | 随项目目录，无需填 | QQ 容器的 `/data` | 读写，含已有凭证 |

**已有音乐放 Music，新保存的音乐放 MusicArchive。** 两个目录不要相同，也不要互相包含。暂时没有音乐也要先建空文件夹。没有独立音乐盘的新用户也可保留模板中的 `./music` 和 `./archive`，这表示程序目录里的两个文件夹，提前建好即可。自动播放缓存另存在 `jukebox-data/cache`，不用配置长期归档也可以使用。

<a id="install"></a>
## 二、第一次安装

### 1. 准备 Docker 和终端

在飞牛应用中心安装并启动 Docker。以下命令在 **NAS 的终端** 执行，不是在电脑本地执行。若使用 SSH，可在飞牛开启局域网 SSH，Windows 打开 PowerShell 或 macOS 打开终端，输入 `ssh 用户名@飞牛局域网IP`，按提示登录。输入密码时没有字符回显是正常的。不要向公网开放 SSH 或点歌端口。

登录后先输入：

```sh
docker compose version
id
```

能看到 Compose 版本号才继续。如果找不到命令或无法访问 Docker，请先确认 Docker 已启动、当前账号有管理权限。`id` 显示的是当前用户；如果显示 `uid=0(root)`，用 `id 普通用户名` 查你准备用来读写音乐的账号。例如 `uid=1000(alice) gid=1001(staff)` 就填 `APP_UID=1000`、`APP_GID=1001`。不要把 `groups=` 后的一串数字一起填进去。

### 2. 下载并放好源码

1. 在电脑上[下载 GitHub 最新源码 ZIP](https://github.com/Gracetechvip/office-jukebox/archive/refs/heads/main.zip)，解压。无需安装 Node.js 或单独下载 FFmpeg。
2. 在飞牛文件管理器中建立前面图里的 `jukebox`、`Music` 和 `MusicArchive`。已有音乐直接用原目录，无需搬动。进入 `jukebox`，新建 `jukebox-data` 和 `qq-data`。
3. 打开解压出的 `office-jukebox-main` 文件夹，把**里面的内容**上传到 `jukebox`。开启显示隐藏文件，确认 `.dockerignore`、`.env.example` 一起上传。不要多套一层 `office-jukebox-main`。
4. 在飞牛文件管理器的权限设置中给上一步的普通账号授予表中权限。要检查子目录和文件，不能只看最外层文件夹。不要把整个 NAS 设为所有人可写。

回到终端，以下第一行换成你自己的程序目录。每行执行完，确认没有报错再继续；不要复制终端里的 `$`、`#` 或用户名提示符。

```sh
cd /vol3/1000/WWW/jukebox
pwd
ls -ld docker-compose.yml Dockerfile Dockerfile.qq .dockerignore .env.example server.js src admin public jukebox-data qq-data
```

如果提示文件不存在，先检查上传层级和隐藏文件，不要在错误的目录启动。

### 3. 创建自己的配置文件

在飞牛文件管理器复制 `.env.example`，将**副本**重命名为 `.env`。也可用下面这行命令代替复制，已有 `.env` 时不会覆盖：

```sh
test -e .env || cp .env.example .env
```

用文本编辑器打开 `.env`，不是 `.env.example`。文件名开头有一个点，结尾**没有 `.txt`**。下面以两个独立音乐目录为例，先核对并修改两个数字和两条路径。每个键只写一次，保存为 UTF-8 纯文本。

```dotenv
PORT=3303
APP_UID=1000
APP_GID=1000
MUSIC_DIR=/vol3/1000/WWW/Music
ARCHIVE_DIR=/vol3/1000/WWW/MusicArchive
MUSIC_SOURCES=netease,qq
NETEASE_LEVEL=exhigh
QQ_TYPE=M500
CACHE_MAX_MB=2048
PREFETCH_COUNT=2
ARCHIVE_HOSTS=
```

- `PORT` 是浏览器访问端口。若 3303 被其他程序使用，可换成空闲端口，例如 3308，后面的访问地址也要一起改。
- `MUSIC_SOURCES=` 留空表示只显示本地曲库。默认 Compose 仍会构建并启动两个在线服务；这不是离线安装包。
- `ARCHIVE_HOSTS=` 新装留空即可。它不是音乐目录，也不是登录凭证。只有需要长期保存且有授权时才在后台设置。不要把会员密码或 Cookie 填入这个字段。
- 文件夹名有空格时把整个路径用英文双引号包住。Linux 区分 `Music` 和 `music`，不要填写 Windows 盘符、共享网络地址、网页 URL 或容器内的 `/music`、`/downloads`。

### 4. 检查、启动并核对挂载

先让 Docker 检查配置：

```sh
docker compose config -q
```

无报错通常表示配置语法通过，但**不代表文件夹可读写**。随后执行：

```sh
docker compose up -d --build
docker compose ps
docker compose logs --tail=50 jukebox qq
```

首次需要联网获取镜像、系统软件包、第三方 QQ 源码和依赖。等待构建完成。`jukebox`、`qq-api`、`netease-api` 应在运行，健康检查可能还显示 `starting`；若反复 `Restarting`，先排查日志。

```sh
docker inspect jukebox --format '{{range .Mounts}}{{println .Source " -> " .Destination " RW:" .RW}}{{end}}'
```

本例应看到以下三条，顺序不重要。`RW: false` 表示只读，**音乐库只读是正确的**。

```text
/vol3/1000/WWW/jukebox/jukebox-data -> /app/data RW: true
/vol3/1000/WWW/Music -> /music RW: false
/vol3/1000/WWW/MusicArchive -> /downloads RW: true
```

### 5. 让第一首歌响起来

先限制仅管理员设备能访问 3303，创建首位超级管理员后再开放给同事。假设飞牛局域网地址是 `192.168.1.20`，请换成自己的 IP，**不要把飞牛管理网页原有端口再拼上去**。

1. **管理员电脑**：打开 `http://192.168.1.20:3303/admin`，创建管理员。进入「音源管理 → 检测存储」，确认数据、缓存和曲库权限。曲库检测只抽样，不代表每首都能读。
2. **准备音乐**：将一首可播放的 MP3 放进 `Music`，后台「本地曲库 → 扫描曲库」。相对子目录留空，表示扫描整个 `/music`。只扫 `Music/午休` 时填 `午休`，不要再填完整路径。
3. **接音箱的设备**：后台「控制室」生成配对码。在播放手机或电脑打开 `http://192.168.1.20:3303/play`，点开始播放并输入配对码，保持页面在前台。浏览器拦截自动播放时再点一次播放。
4. **同事手机**：连同一局域网，打开 `http://192.168.1.20:3303/order`，选择「飞牛本地」并点歌。确认音箱出声、播放进度前进，后台有播放记录。
5. **可选在线音源**：超级管理员进入「音源管理 → 音源登录」，按平台提示登录。手动检测使用队列样本或输入歌曲编号。登录有效不代表能获取播放地址；取得地址也不代表已实际播放。无需为本地播放登录会员。

<a id="upgrade"></a>
## 三、已有版本升级：先保留数据，再覆盖程序

**不要照着新装步骤重新创建数据目录。** 先进入旧项目目录，确认是原来的项目。若旧版文件夹或容器名不同，请替换为实际名称。

```sh
cd /vol3/1000/WWW/jukebox
pwd
docker compose ps
docker inspect jukebox --format '{{range .Mounts}}{{println .Source " -> " .Destination " RW:" .RW}}{{end}}'
docker inspect jukebox --format '运行账号：{{.Config.User}}'
```

1. **记下旧路径**：保存上面输出。`/music` 左边的目录对应 `MUSIC_DIR`，`/downloads` 左边对应 `ARCHIVE_DIR`。如果旧版没有 `/downloads`，另建一个空的 `MusicArchive`。若旧版已在用归档目录，不要改到空目录；改配置不会迁移文件。
2. **停止并备份**：执行 `docker compose stop`。用飞牛文件管理器把完整旧项目复制到另一处私有备份位置，包含隐藏文件、数据库及 `-wal`、`-shm` 文件。独立音乐目录、归档目录和自定义挂载也要另行备份。确认备份可读后再继续。
3. **合并新版**：下载[最新源码 ZIP](https://github.com/Gracetechvip/office-jukebox/archive/refs/heads/main.zip)，解压后把内层源码合并到原项目目录。选择「同名文件覆盖、文件夹合并」，不要先清空目标。以下表格决定哪些不能动。

| 文件或目录 | 怎么处理 |
|---|---|
| `.env`、`jukebox-data/`、`qq-data/`、旧版 `data/` | 保留原件。不要用空文件夹覆盖，也不要仅复制数据库主文件 |
| `music/`、`archive/`、外部 `Music/`、`MusicArchive/` | 保留原音乐及挂载关系，不做镜像同步删除 |
| `server.js`、`src/`、`admin/`、`public/`、`Dockerfile`、`Dockerfile.qq`、`.dockerignore` | 整套更新，不只换页面。自己替换过的图标先备份 |
| `docker-compose.yml` | 先比较旧版自定义端口、路径、网络及服务名称，再合并新版配置 |
| `.env.example`、`README.md`、`tests/`、`docs/` | 可以更新，模板不是实际运行配置 |

4. **检查权限**：新版点歌和 QQ 服务默认用普通账号 `1000:1000`，不一定与旧版 root 一样。核对 `.env` 的 `APP_UID`、`APP_GID` 以及表中目录和已有文件的权限。旧版无 `.env` 时先根据旧挂载填写，不要直接套用默认路径。不要使用 `chmod -R 777`。
5. **重新启动**：仍在原项目目录，先运行 `docker compose config -q`，通过后执行：

```sh
docker compose up -d --build
docker compose ps
docker compose logs --tail=50 jukebox qq
```

6. **验收**：核对挂载、原账号、品牌、歌单、缓存和本地曲库。用原账号登录，进入「音源管理 → 检测存储」。如果突然要求创建首位管理员，**不要注册新账号**，先停服务核对 `/app/data` 是否指向旧数据目录。

**回滚**：停止新版，保留升级后新产生的音乐和数据副本。恢复同一份备份中的旧代码、`.env`、Compose、完整数据目录及原挂载关系，再从旧目录重建启动。不要把新旧数据库日志混用，不要执行 `docker compose down -v`。回滚会丢失备份之后未另行保存的变更。

<a id="trouble"></a>
## 四、常见问题对照表

| 现象 | 先检查什么 |
|---|---|
| `no configuration file provided` | 运行 `pwd` 和 `ls -la`，进入能直接看到 `docker-compose.yml` 的那层目录 |
| `bind source path does not exist` | 核对 `.env` 的 `ARCHIVE_DIR`。创建真实目录，检查大小写，重新应用 Compose |
| `EACCES ... /app/server.js` | 确认上传了新版 `Dockerfile`、`.dockerignore` 和 `src/`。新版构建会处理程序读取权限；只重启旧容器无效 |
| `SQLITE_CANTOPEN` 或只读数据库 | 先停服务备份。检查 `/app/data` 是否为原路径且 `RW: true`，普通账号能否读写已有数据库及日志文件 |
| 本地曲库为空 | 对照挂载输出，检查 `/music` 左侧是否是真正的音乐目录。`./music` 与上级的 `Music` 不是同一处。修复后重新扫描 |
| 文件看得见却播不了 | 文件夹能列出文件名不代表文件可读。检查具体歌曲和每一级目录的访问权限，再检测 FFmpeg 和缓存写入 |
| 一直待缓存 | 进入「音源管理」查看歌曲状态和存储检测。默认只提前缓存后面两首；在线播放缓存不是长期下载，无须填写 `ARCHIVE_HOSTS` |
| 网易云提示 `-460` | 程序暂停该平台自动请求，不要反复扫码或重启。先用本地或 QQ，稍后手动检测一首有权播放的歌。仅登录成功不能解除保护 |
| 手机打不开 | 检查 NAS 局域网 IP、端口、容器状态、防火墙和访客 Wi-Fi 隔离。手机不能用 `localhost` 访问 NAS |

只改 `.env` 时通常执行 `docker compose up -d` 重新应用即可，单纯 `restart` 不会重新读取 Compose 环境。改了源码或 Dockerfile 才需要带 `--build`。排查时不要公开完整配置、原始日志、扫码信息、Cookie 或带签名的音频链接。

[返回项目首页](../README.md)

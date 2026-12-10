# 拒绝路径

判断一次写入是否属于项目本地时用这份清单。所有位置都在当前机器上解析，不要写死盘符或用户名。

## 项目垃圾文件一律禁止

除非当前项目根本身就在该路径里：

- 与项目根不同的卷，尤其是项目不在系统盘时的操作系统盘
- 系统临时目录：`os.tmpdir()`、`%TEMP%`、`%TMP%`、`%TMPDIR%`、`/tmp`、`/var/tmp`、`/private/tmp`
- 用户媒体目录：桌面、下载、文档、图片、音乐、视频、电影（`~/…` 以及 XDG user-dirs）
- Windows：`%LOCALAPPDATA%\Temp`、`%SystemRoot%`、`%ProgramFiles%`、`%ProgramFiles(x86)%`、`%ProgramData%`、`%SystemDrive%\Temp`
- macOS：`/System`、`/Library`、`/Applications`、`~/Library/Caches`、`~/Library/Logs`
- Linux：`/usr`、`/bin`、`/sbin`、`/etc`、`/opt`、`/var/cache`、`/var/log`、`~/.cache`
- `~/.pi-desktop/logs`
- `~/.pi-desktop/cache`
- `~/.codex/visualizations/`
- `~/.codex/tmp/`

## 不要用系统临时目录，改写到这里

一次性文件用 `$PI_SCRATCH_DIR`；项目本地缓存和一次性测试用 `$project/Temp` 或 `$project/Temp/cache`：

| 工具 | 环境变量 / 参数 |
| --- | --- |
| 通用 | `TMP`、`TEMP`、`TMPDIR` |
| Python | `PYTHONPYCACHEPREFIX`、`PIP_CACHE_DIR`、`UV_CACHE_DIR`、`PYTHONDONTWRITEBYTECODE` |
| pytest | `--basetemp Temp/tests/pytest` |
| Node / npm | `npm_config_cache`、`npm_config_tmp` |
| pnpm | 只有确实需要本地 store 时才设 `PNPM_STORE_DIR` |
| Go | `GOCACHE`、`GOTMPDIR` |
| Rust | 一次性构建用 `CARGO_TARGET_DIR` |
| Hugging Face | `HF_HOME` |

不要用 `npm install -g` 或 `pip install --user` 把文件停在系统盘。用项目 venv 或 `node_modules`。

## 允许的主目录写入

仅当用户要求改 PI / Codex 自身时：

- `~/.pi-desktop/plugins/`
- `~/.pi/agent/`（`AGENTS.md` 及相关）
- `~/.codex/skills/`
- `~/.codex/config.toml`
- `~/.codex/AGENTS.md`

一次性文件始终允许：`$PI_SCRATCH_DIR`（会话草稿是 `~/.pi-desktop/scratch/` 时也算）。


不能当垃圾倾倒场：`~/.codex/tmp`、sessions、visualizations、`~/.pi-desktop/logs`。

不能当项目根：名为 `Temp` 的倾倒目录、桌面/下载本身、用户主目录、AppData、系统临时目录、Windows / Program Files。

## 永不放行的凭据位置

这些位置即使 `explicit=true` 也拒绝。写入按目录拒绝；读取按其中的凭据文件拒绝（见括号），两侧不再互相矛盾：

- `~/.ssh/`、`~/.aws/`、`~/.gnupg/`、`~/.kube/`、`~/.docker/`
- `~/.config/gh/`、`~/.config/gcloud/`（写侧是整个目录；读侧只覆盖 `hosts.yml` / `hosts.yaml` 与 `application_default_credentials.json`，同一目录下的其他配置不受影响）
- `~/.pi-desktop/secrets/`
- `~/.netrc`、`~/.pypirc`、`~/.npmrc`、`~/.pgpass`、`~/.git-credentials`

## 网络路径

`\\server\share\…`、`//server/share/…` 和 `\\?\…` 设备路径按字符串直接拒绝，不探测共享，也不当项目根。

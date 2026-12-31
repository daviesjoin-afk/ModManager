## Star_Modmanager v1.1.3

### 修复 · 热更新在国内网络连不上

- **检查更新四级降级**，任意一条通就能用：
  1. `api.github.com` 直连；
  2. `gh-proxy.com` 代理的 GitHub API（绕过 API 限流 / 被墙）；
  3. `releases.atom`（无 API 频率限制，支持镜像）；
  4. 仓库根目录 `update.json`（raw / gh-proxy / ghproxy.net / jsDelivr）。
- **下载安装包先并发测速**：对 `ghproxy.net`、`gh-proxy.com`、`github.moeyy.xyz`、`ghfast.top` 和直连做 `Range 0-1023` 探测，按延迟排序后再下载，失败自动换下一个镜像。
- 保留断点续传、截断检测、大小校验；某个镜像下到一半断了会从已有字节继续，不重下整包。
- Release 页面按钮仍给官方地址，方便手动下载兜底。

### 同时包含 v1.1.2 的全部内容

- 详情面板「部署目标目录」改为**可选覆盖**：绿色「已自动归位，无需手动设置」，预设自动高亮；修复 Witcher 3 `mods/xxx` 下点「Mods 目录」会变成 `Mods/mods/xxx` 的重复嵌套 bug。
- 简介只保留「这个是干嘛的」：`【干什么的】/【用途】/【功能】` 之外的 `【怎么装】【怎么卸】【更新日志】` 全部丢弃，纯文本最多 600 字；老 Mod 打开详情自动重读精简。
- 启动体检新增 Mod 部署结构检查（0 字节、`mods` 根目录散落文件、缺 `content/`、`.bundle` 位置错误、`.ws` 脚本未合并、命名不规范），闪退后分数封顶 68 分并引导 50/50。
- 失败提醒一键清空、应用本体热更新面板。

### 下载

- `Star_Modmanager-Setup-1.1.3.exe`：标准安装版（推荐）
- `Star_Modmanager-1.1.3-Portable.exe`：免安装便携版
- `SHA256SUMS.txt`：SHA256 校验值

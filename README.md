<p align="center">
  <img src="./assets/readme/hero.svg" width="100%" alt="claude-zh-guard：给 Windows 版 Claude Desktop 装上中文界面，官方自动更新再也撞不坏；右侧是 cdzh doctor 体检全绿的输出">
</p>

**打不坏的 Claude Desktop 汉化管理器**——给微软商店版 Claude Desktop 装上简繁中文界面，并用备份、守护和自动回滚降低官方更新带来的风险。

![platform](https://img.shields.io/badge/platform-Windows_10+-00599C) ![runtime](https://img.shields.io/badge/Node.js-%E2%89%A522.7-339933) ![license](https://img.shields.io/badge/license-MIT-green) ![claude](https://img.shields.io/badge/Claude_Desktop-4.29%E2%80%9318.35363.2 tested-D97757) ![coverage](https://img.shields.io/badge/%E8%AF%8D%E5%85%B8%E8%A6%86%E7%9B%96-99.9%25-6FBF73)

## 为什么会有这个项目

Claude Desktop 的界面包 `ion-dist.asar` 被 [javaht/claude-desktop-zh-cn](https://github.com/javaht/claude-desktop-zh-cn) 等汉化方案改写后，官方后台静默更新的差量部署会发现哈希对不上、强制重写文件——写坏的那天，应用就永远卡在 *"Couldn't connect to Claude / ERR_UNEXPECTED"*（真机实录：`ion-dist.asar` 被写成 **0 字节**）。

claude-zh-guard 从架构上终结这个循环：**纯净备份在包外、更新走受控管线、坏了自己修回来**。你只管用中文界面，升级的事它管。

## 快速开始

要求：Windows 10+，[Node.js](https://nodejs.org) ≥ 22.7（原生运行 TypeScript，无需构建）。

```bat
node src\cli.ts doctor                  :: 先体检，看看现状（只读）
node src\cli.ts install --yes --launch --autopilot --elevate
                                        :: 装中文界面 + 注册自动更新守护
```

默认保留官方自动更新。`--autopilot` 会注册每 2 分钟静默巡检的计划任务：Store 推新版、注册被延迟、旧包被写成 0 字节时，自动注册新版、备份、重打补丁并启动。任务用隐藏的 wscript 运行，不弹 UAC，也不闪 cmd 窗口。想彻底避免更新覆盖补丁，可加 `--disable-updates` 或运行 `updates off`。

以后想升级 Claude：

```bat
node src\cli.ts update    :: 恢复纯净 → 放行官方更新 → 自动重打补丁 → 重启
```

<p align="center">
  <img src="./assets/readme/workflow.svg" width="100%" alt="cdzh update 四阶段：恢复纯净 → 放行官方更新 → 重打补丁 → 体检全绿，失败自动回滚">
</p>

日常还有三道保险：`doctor` 一键体检（含 autopilot 任务路径检查，仓库搬过家会提醒重新注册）；`repair` 损坏自愈；`autopilot` 自动处理官方更新（`autopilot install --elevate` 注册，`autopilot status` 查看，日志在 `%LOCALAPPDATA%\claude-zh-guard\autopilot.log`）。每个版本会保存一份约 570 MB 的纯净备份，版本多了用 `backups prune --keep 3` 只保留最近 3 个（当前版本始终保留），先加 `--dry-run` 可预览。

## 和原方案比，强在哪

| | javaht/claude-desktop-zh-cn | claude-zh-guard |
|---|---|---|
| 重建方式 | 全量解包 4532 个文件再重打包 | 外科式流式重建，不落地临时文件 |
| integrity 块 | 有 | 有（实测 Claude 4.29+ 缺它=启动即崩溃） |
| 补丁面 | i18n + 3914 条硬编码替换（事故重灾区） | i18n 词典 + 语言白名单 + en-US 中文覆盖 + gated 消息精确兜底，缺词回退英文 |
| 备份 | 包内 `.zh-cn-backups`，复用最旧一份 | 包外按版本管理（ion-dist + app.asar + exe），哈希校验 |
| 官方更新 | 手动应对 | 默认保留；受控管线 + 守护自愈 + 可选禁更 |
| 出问题后 | 提示"可能不完整" | journal 事务自动回滚，`repair` 一键自愈 |

## 命令参考

<details>
<summary>全部命令与选项</summary>

```text
doctor                  只读体检：安装/补丁/哈希/备份/策略 全项检查
install                 安装汉化补丁（幂等；自动备份、失败回滚）
uninstall               卸载补丁，恢复官方纯净状态
repair                  自愈：损坏→备份恢复；版本变更→重打补丁
update                  受控官方更新管线（--direct 绕过内置更新器，直装官方 MSIX）
autopilot [install|uninstall|status]  自动守护：处理 Store 更新/延迟注册/0 字节并重打补丁
watch                   守护巡检（--interval 秒数；--no-auto-fix 只提醒）
watch-task install|uninstall   注册/注销开机守护计划任务
updates on|off|status   官方自动更新策略（默认保留，off 为可选加固）
backups status|prune    备份体积 / 只保留最近 N 个版本（--keep N，默认 3，当前版本始终保留）
dict check|sync         词典覆盖率 / 从上游仓库同步
launch                  MSIX 激活启动 Claude（启动前自检，损坏自动修复）
```

选项：`--lang zh-CN|zh-TW|zh-HK` · `--yes` · `--launch` · `--direct` · `--keep N` · `--dry-run` · `--disable-updates` · `--autopilot` · `--quiet` · `--elevate`
</details>

## 工作原理

Claude 前端有正规的 i18n 系统：运行时加载 `/i18n/<语言>.json`，缺失键回退英文；Claude 4.23118 起主进程菜单还从 `app.asar` 内的 `resources/i18n` 读词库。补丁做六件事：

1. 向 `ion-dist.asar` 追加 `i18n/zh-CN.json`（+ dynamic 覆盖层；statsig 覆盖层仅在官方提供该词库的版本生效）
2. **把中文词库合并覆盖进 `i18n/en-US.json`**——官方 4.29+ 固定按 en-US 加载，且渲染进程约 1 秒后会把 locale 写回 en-US，只加 `zh-CN.json` 不会生效
3. 在界面 JS 的语言白名单里插入 `"zh-CN"`，并补语言选择器的中文名称
4. **本地化 gated 消息**：Claude 5.x 有一批只在 JS `defaultMessage` 里、不在本地词库中的消息；用现有词典与上游硬编码表做精确英文匹配，把兜底文案换成中文。18.x 新增的 `i18n/frame-shell/` 词库（Artifact 框架页，官方不含中文）没有对应中文 JSON，其文案同样由这一步覆盖
5. 就地改写 `app.asar`（保留 6 个 unpacked 原生模块/exe 条目），把桌面词库合并进 `resources/i18n/en-US.json` 并补 `resources/i18n/zh-CN.json`，让原生菜单栏也显示中文
6. 补全 per-file integrity 块（**实测 Claude 4.29+ 没有它启动即崩**），同步 `Claude.exe` 内嵌的 `ion-dist.asar` 与 `app.asar` 头部哈希

备份会同时保存 `ion-dist.asar`、`app.asar` 和 `Claude.exe`，失败或卸载时三件一起还原。诊断脚本（asar 哈希探测、崩溃转储解析、未汉化审计）在 [`scripts/`](scripts/)。

## 词典与致谢

界面词典来自 [javaht/claude-desktop-zh-cn](https://github.com/javaht/claude-desktop-zh-cn)（MIT），简繁繁体（zh-CN/TW/HK）三套齐备，见 [NOTICE](NOTICE)。`dict sync` 会浅克隆并同步上游最新词典，`dict check` 查看三套词库（前端 / dynamic / 主进程）对当前版本的覆盖率（18.35363.2 实测：前端 99.9%、dynamic 100%、主进程 100%；18.x 官方 `zh-Hans` 壳层词库本身已覆盖 1,889/1,897 键）。上游未覆盖的 gated 消息由 `hardcoded-zh-*.json` 精确英文匹配 + `extra-zh-CN.json` 人工补充兜底，18.35363.2 实测本地化 62,942 处 `defaultMessage`；ICU 占位符不一致或同一英文存在多种译法时跳过，避免运行时报错或误译。主进程缺失词条由 `desktop-extra-zh-CN.json` 补齐，前端新键由 `frontend-extra-zh-CN.json` 按 id 补齐（与上游词典分离，`dict sync` 不会覆盖；18.35363.2 新增 3,212 条，未覆盖的 32 条为模型名 / 按键名 / 纯占位符等设计上保留英文的条目）。

## 官方更新后打不开

Store 后台更新会先对旧包做热更新，已打补丁的 `ion-dist.asar` / `app.asar` 可能被写成 0 字节，同时新版因旧版在运行而延迟注册。

最省事：`node src\cli.ts autopilot install --elevate` 注册守护，之后每 2 分钟静默检查并自动修复，不需要手动操作。手动处理步骤：

1. 先运行 `node src\cli.ts launch`：同版本 0 字节会自动从备份修复并重打补丁。
2. 如果 `C:\Program Files\WindowsApps` 下已有更新的 `Claude_<版本>_x64__pzs8sxrjxfjjc` 目录，但 `Get-AppxPackage -Name Claude` 仍是旧版本：先退出 Claude 和 `CoworkVMService`，再强制注册新版（把路径换成实际版本）：

```powershell
Add-AppxPackage -Register "C:\Program Files\WindowsApps\Claude_<版本>_x64__pzs8sxrjxfjjc\AppxManifest.xml" -DisableDevelopmentMode -ForceApplicationShutdown
```

3. 新版注册后运行 `node src\cli.ts install --yes --elevate` 重打补丁。

### 官方更新源不可达（403 / 超时）

Claude 内置更新器会先请求 `https://api.anthropic.com/api/desktop/win32/x64/msix/update?...` 获取版本清单；该请求返回 403（常见于代理节点落在受限地区）或超时（代理切换/不可用）时，应用不会提示，只是永远不更新。`cdzh doctor` 会读取 Claude 主日志并给出「官方更新检查失败」警告。

确认官方有新版后，可以绕过内置更新器直接安装官方 MSIX：

1. 查询更新源（`device_id` 用任意 UUID 即可），取 `releases[].updateTo` 里的 `url` / `sha256` / `size`：

```powershell
curl -sS "https://api.anthropic.com/api/desktop/win32/x64/msix/update?device_id=00000000-0000-4000-8000-000000000000&version=<当前版本>&os_version=<系统版本>"
```

2. 下载 `.msix`，核对 sha256 与数字签名（发布者应为 `Anthropic, PBC`）：

```powershell
Get-AuthenticodeSignature .\Claude-<版本>.msix | Format-List Status, SignerCertificate
```

3. 退出 Claude 与 `CoworkVMService` 后原地安装（同发布者的 MSIX 升级不需要管理员）：

```powershell
Add-AppxPackage -Path .\Claude-<版本>.msix
```

4. 等待 2 分钟让 Autopilot 自动备份并重打补丁，或手动运行 `node src\cli.ts install --yes --elevate`。

以上四步也可以一条命令完成（需要管理员权限来接管新版本包目录）：

```bat
node src\cli.ts update --direct --elevate
```

它会查询更新源、下载并校验 sha256 与 Authenticode 签名、退出 Claude、原位安装、备份并重打补丁；已是最新版时直接返回。

## 已知缺口

- `i18n/frame-shell/`（Artifact 框架页）官方只随包提供 10 种语言、不含中文；该页文案由 JS `defaultMessage` 本地化兜底（18.35363.2 实测 1,817/2,280 条），未覆盖条目回退英文。
- `frontend-extra-zh-TW.json` / `frontend-extra-zh-HK.json` 尚未同步本轮新增的 zh-CN 词条，繁体界面暂回退上游词典覆盖率。

## License

[MIT](LICENSE) © claude-zh-guard contributors。补丁会修改应用包内文件并重写 `Claude.exe` 内嵌哈希（签名状态改变），仅限个人设备自用，请遵守 Anthropic 服务条款。

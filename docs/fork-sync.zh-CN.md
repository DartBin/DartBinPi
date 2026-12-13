# 桌面上游同步（已停用）

> **本流程已停用。** 自 v0.1.0 起，DartBin Pi 与 `abcwyc/pi-agent-desktop` 切割：
> 不再拉取它的代码、Release、Homebrew cask 或版本号，桌面壳、原生菜单与发行版本
> 都由本仓库自行维护。仓库里不要再添加 `upstream` 合并路径或 `component-updates`
> 工作流。

现在只有两层更新来源：

1. **桌面壳与原生集成**：`src-tauri/` 与 `app/native-theme.css`，直接在本仓库修改。
2. **pi-web 图层**：固定版本在 `vendor/pi-web.pin`，通过
   [固定上游补丁层](agents/dartbin-layers.md)（`layer/patches/`）叠加，发布前运行
   `node scripts/dartbin-layer.mjs check` 与 `--local` 校验。

版本号、发布说明与双机发版流程见[发布说明](release.md)。旧文档里关于
`martin666888/pi-agent-desktop`、`upstream/main` 合并与 PR 的内容仅作历史记录，不要执行。

# DartBin Pi v0.1.3 (Windows)

> 本次为 **Windows 单独发版**（macOS 继续保持 `v0.1.2`；自本版本起两端独立维护更新通道，互不阻塞）。

## 核心修复

- 修复 Windows `v0.1.2` 在触发启动诊断时窗口卡在 `about:blank` 白屏无响应的问题：改为将自包含静态 HTML 写入日志目录并通过本地 `file://` 加载，确保报错信息与「重试启动 / 打开日志目录 / 复制诊断报告 / 退出」按钮离线稳定展示。
- 扩展 Windows `Node.js` 可执行文件探测路径，覆盖 `Program Files`、`Program Files (x86)`、`LOCALAPPDATA\Programs\nodejs`、`NVM_SYMLINK`、Volta、Scoop、fnm 等常见安装位置，减少误报缺少 Node 环境。

## 升级架构与稳定性

- **Windows / macOS 分平台独立升级**：客户端升级检查与清单校验切换为分平台通道（`windows/version.json` 与 `windows/tauri-latest.json`），官网下载链接改为按 tag 固定的不可变地址，支持两端独立发版与版本不一致。
- 加固 Magpie 插件下载与安装链路：修复一键安装时未启用系统 `curl` 回退的问题，拆分 API 与网页回退超时，改为流式落盘校验 SHA-256，并在 macOS 侧自动探测系统代理（`scutil --proxy`）及清理隔离属性。

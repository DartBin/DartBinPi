# DartBin Pi 更新

## 更新 Pi 核心

在打包后的桌面版打开「设置 → 通用 → Pi 核心 → 检查更新」。若当前系统和架构有较新的兼容运行时，点击「下载并升级」。上游版本和可在线升级的版本分别显示，后者由 DartBin 的签名发布提供。

下载后由桌面端验签，并将完整运行时放在应用数据目录。任务结束后，点击「重启 DartBin Pi」应用更新。旧实例和本地服务退出后，启动器会重新打开同一份应用。在 macOS 上也可以从应用菜单选择「Restart DartBin Pi…」。新版启动或 Code Mode 自检失败时，应用会尝试已安装的上一版，再回退到桌面包自带版本。会话、模型和扩展配置继续使用原有 Pi Agent 目录。

## 更新桌面应用

桌面更新包包含 Tauri 壳和随附运行时。Tauri 使用 DartBin Pi 的发布清单和构建时内置的公钥。签名产物由发布机本地构建。参见[打包操作](release.md)及 [DartBin Pi Releases](https://github.com/DartBin/DartBinPi/releases)。

# DartBin Pi

[English](./README.md) | **简体中文**

DartBin Pi 是基于 Pi 和 pi-web 修改而来的桌面应用，由 DartBin 独立维护。可以按项目继续会话、浏览和预览文件、运行定时任务，以及查看对话生成的产物。

安装包统一从 [DartBin Pi Releases](https://github.com/DartBin/DartBinPi/releases) 获取。当前桌面构建需要本机安装 Node.js 22.19 或更高版本。应用可读取已有 Pi 会话，默认使用 Pi 的数据目录 `~/.pi/agent`。

## 开发与打包

```sh
node scripts/dartbin-layer.mjs check
node scripts/dartbin-dev.mjs
```

开发时由固定版本的 pi-web 和 DartBin 补丁组装应用。仓库维护公开补丁和桌面壳。维护者可在打包时加入保存在本机的发布桥接。详见[打包发布说明](docs/release.md)和[源码、成品及私人数据的边界](docs/agents/git-privacy-audit.md)。

运行 `npm run desktop:dev` 可以编译并打开 Tauri 调试窗口。持有本地桥接补丁的开发者可运行 `npm run desktop:dev -- --local`，在调试窗口里一并加载雪景等本地效果。

## MIT 许可证与上游来源

本仓库中 DartBin Pi 新增和修改的代码采用 [MIT 许可证](LICENSE)。上游项目保留各自的原始版权及许可声明。

- **Pi** 提供编程 Agent 运行时。DartBin Pi 通过 npm 引入 Pi SDK。[Pi v1.9.0 源码与许可证](https://github.com/earendil-works/pi/blob/v1.9.0/LICENSE)
- **pi-web** 是 Web 界面的代码基础。DartBin Pi 在其上应用自己的补丁，修改界面并加入工作区功能。[pi-web v0.22.0 源码与许可证](https://github.com/agegr/pi-web/blob/50ce24a34544d593df951b905930d95175e9096c/LICENSE)
- **pi-agent-desktop** 是 Tauri 桌面壳及原生主题的来源。DartBin Pi 在此基础上作了适配。[桌面壳源码与许可证](https://github.com/abcwyc/pi-agent-desktop/blob/2d42255aed3db8280f9d7352f7217b6967b52805/LICENSE)

以源码或二进制形式再分发 MIT 许可代码的副本或实质部分时，请保留适用的版权及许可声明。字体、图标及其他第三方组件继续适用各自的许可证。详见[第三方许可声明](public/THIRD_PARTY_NOTICES.txt)、[字体许可证](public/fonts/LICENSE-material-symbols.txt)和 [Catppuccin 图标许可证](public/icons/catppuccin/LICENSE)。

# 参与 DartBin Pi 开发

[English](../CONTRIBUTING.md)

在固定的 pi-web 版本之上开发 DartBin 公开补丁。将功能放在 DartBin 自己的模块中，在上游文件里保留必要的连接点。沿用 Pi 的扩展接口，让会话和扩展继续兼容 Pi CLI。

提交前运行 `node scripts/dartbin-layer.mjs check` 和相关测试。修复缺陷时附上复现步骤，示例应使用合成的路径、凭据和会话。

本地发布层和私人数据留在 Git 仓库之外。详见[分层开发说明](agents/dartbin-layers.md)和[源码、成品及私人数据的边界](agents/git-privacy-audit.md)。

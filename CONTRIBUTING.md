# Contributing to DartBin Pi

[简体中文](docs/CONTRIBUTING.zh-CN.md)

Start with the pinned pi-web source and the public DartBin overlay. Keep changes to upstream files limited to the points that connect DartBin features. Use the existing Pi extension interfaces so sessions and extensions remain compatible with the Pi CLI.

Before opening a change, run `node scripts/dartbin-layer.mjs check` and the tests for the affected area. Include a reproduction for a bug fix and replace real paths, credentials, and transcripts with synthetic fixtures.

The local release layer and private user data stay outside Git. See the [layer guide](docs/agents/dartbin-layers.md) and [source and release boundary](docs/agents/git-privacy-audit.md).

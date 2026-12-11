# DartBin Pi

**English** | [简体中文](./README.zh-CN.md)

DartBin Pi is an independently maintained desktop app based on Pi and a modified version of pi-web. It brings conversations and project workspaces together with file previews, scheduled tasks, and artifact browsing.

Download available installers from [DartBin Pi Releases](https://github.com/DartBin/DartBinPi/releases). The current desktop build uses Node.js 22.19 or newer on the host. DartBin Pi can open existing Pi sessions and uses the Pi agent data directory (`~/.pi/agent` by default).

## Develop and package

```sh
node scripts/dartbin-layer.mjs check
node scripts/dartbin-dev.mjs
```

The app source is assembled from the pinned pi-web version and the DartBin patch. The repository contains the public overlay and desktop shell. The maintainer's local release bridges are applied during desktop packaging. See the [release instructions](docs/release.md) and [source and release boundary](docs/agents/git-privacy-audit.md).

Run `npm run desktop:dev` to compile and open the Tauri development window. Use `npm run desktop:dev -- --local` to load local effects in that window.

## License and upstream credits

The code added or modified by DartBin Pi in this repository is available under the [MIT License](LICENSE). The upstream projects retain their original copyright and license notices:

- **Pi** provides the coding agent runtime. DartBin Pi integrates the Pi SDK as an npm dependency. [Pi v1.9.0 source and license](https://github.com/earendil-works/pi/blob/v1.9.0/LICENSE)
- **pi-web** is the base for the web interface. DartBin Pi applies its own patches for the interface and workspace features. [pi-web v0.22.0 source and license](https://github.com/agegr/pi-web/blob/50ce24a34544d593df951b905930d95175e9096c/LICENSE)
- **pi-agent-desktop** is the source of the adapted Tauri desktop shell and native theme. [Desktop shell source and license](https://github.com/abcwyc/pi-agent-desktop/blob/2d42255aed3db8280f9d7352f7217b6967b52805/LICENSE)

If you redistribute copies or substantial portions of the MIT-licensed code in source or binary form, keep the applicable copyright and permission notices. Fonts, icons, and other third-party components remain under their own licenses. See the [third-party notices](public/THIRD_PARTY_NOTICES.txt), [font license](public/fonts/LICENSE-material-symbols.txt), and [Catppuccin icon license](public/icons/catppuccin/LICENSE).

# DartBin Pi Build Guide

Build DartBin Pi locally on macOS or Windows with Node.js 22.19+ and Rust installed:

```sh
npm ci
node scripts/dartbin-layer.mjs check
npm run desktop:build -- --unsigned
```

Official signed installers are published at https://dartbin.online/dartbin-pi/download/.

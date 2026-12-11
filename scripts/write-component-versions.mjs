import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import {
  componentRepositories,
  createComponentManifest,
  readLocalComponentVersions,
  rootDir,
} from "./release-components.mjs";

const destination = join(rootDir, "src-tauri", "resources", "component-versions.json");
const appDir = process.env.DARTBIN_APP_DIR;
const repositories = appDir ? { ...componentRepositories, "pi-agent-desktop": "DartBin/DartBinPi" } : componentRepositories;
const manifest = createComponentManifest(await readLocalComponentVersions(appDir), repositories);
await mkdir(dirname(destination), { recursive: true });
await writeFile(destination, `${JSON.stringify(manifest, null, 2)}\n`);
console.log(`Wrote ${destination}`);

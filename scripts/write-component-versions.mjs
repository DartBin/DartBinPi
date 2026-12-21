import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { computeOverlayHash, createComponentManifest, readLocalComponentVersions, rootDir } from "./release-components.mjs";

// The manifest ships inside the installer, so it must describe the assembled
// pi-web workspace the desktop build compiles. Running this in a plain checkout
// would read the private repo's own node_modules (pi-web is only a patch base
// here) and write versions that never ship.
const appDir = process.env.DARTBIN_APP_DIR;
if (!appDir) {
  throw new Error(
    "DARTBIN_APP_DIR is required: component-versions.json must describe the assembled workspace. Run it through the desktop build (scripts/dartbin-desktop.mjs).",
  );
}

const destination = join(rootDir, "src-tauri", "resources", "component-versions.json");
const manifest = createComponentManifest(
  await readLocalComponentVersions(appDir),
  undefined,
  { overlayHash: computeOverlayHash(rootDir) },
);
await mkdir(dirname(destination), { recursive: true });
await writeFile(destination, `${JSON.stringify(manifest, null, 2)}\n`);
console.log(`Wrote ${destination}`);

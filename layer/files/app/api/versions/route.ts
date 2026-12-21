import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { createRequire } from "node:module";
import { APP_VERSION } from "@/lib/branding";

export const dynamic = "force-dynamic";

const PI_CORE_PACKAGE = "@earendil-works/pi-coding-agent";

/**
 * pi core is a plain npm dependency, so its version comes from the installed
 * package manifest. Resolve the package entry and walk up to its package.json;
 * the exports map hides package.json from require.resolve, and the cwd guess
 * covers a standalone server whose module layout differs.
 */
async function readPiCoreVersion(): Promise<string | null> {
  const candidates: string[] = [];
  try {
    const require = createRequire(import.meta.url);
    let dir = dirname(require.resolve(PI_CORE_PACKAGE));
    for (let i = 0; i < 6; i += 1) {
      candidates.push(join(dir, "package.json"));
      const parent = dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
  } catch {
    // Fall through to the cwd-based path.
  }
  candidates.push(join(process.cwd(), "node_modules", ...PI_CORE_PACKAGE.split("/"), "package.json"));

  for (const file of candidates) {
    try {
      const pkg = JSON.parse(await readFile(file, "utf8")) as { name?: string; version?: string };
      if (pkg.name === PI_CORE_PACKAGE && pkg.version) return pkg.version;
    } catch {
      // Try the next candidate.
    }
  }
  return null;
}

/** Ask npm for pi core's latest release; never installs anything. */
async function readLatestPiCoreVersion(): Promise<{ latest: string | null; error: string | null }> {
  try {
    const response = await fetch(`https://registry.npmjs.org/${PI_CORE_PACKAGE}/latest`, {
      cache: "no-store",
      signal: AbortSignal.timeout(6000),
    });
    if (!response.ok) return { latest: null, error: `registry HTTP ${response.status}` };
    const body = (await response.json()) as { version?: string };
    return { latest: body.version ?? null, error: null };
  } catch (error) {
    return { latest: null, error: error instanceof Error ? error.message : "network error" };
  }
}

/**
 * GET /api/versions - the pi-web version (this app) and the installed pi core.
 *
 * `?check=1` additionally asks the npm registry for pi core's latest version.
 * It is a check only: replacing the SDK under a running server is a
 * maintenance step (npm install + restart), not something this route does.
 */
export async function GET(request: Request) {
  const piCore = await readPiCoreVersion();
  const piWeb = process.env.NEXT_PUBLIC_APP_VERSION ?? null;
  const check = new URL(request.url).searchParams.get("check") === "1";
  const remote = check ? await readLatestPiCoreVersion() : { latest: null, error: null };
  return Response.json({ app: APP_VERSION, piCore, piWeb, ...remote });
}

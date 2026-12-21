import { NextResponse } from "next/server";
import { cwdAccessRefusal } from "@/lib/file-access";
import { hasJsonContentType, isApiRequestAllowed } from "@/lib/request-security";
import { errorMessage } from "@/lib/errors";
import {
  cancelMagpieBackgroundTask,
  checkMagpieLatestRelease,
  cleanMagpieConflicts,
  getMagpieTaskSnapshot,
  importLocalMagpieBinary,
  inspectMagpieStatus,
  setMagpiePluginEnabled,
  startMagpieBackgroundTask,
  startMagpieGateway,
  syncMagpieGatewayModelsToStore,
} from "@/lib/dartbin/magpie-plugin";

export const dynamic = "force-dynamic";

export type MagpiePluginAction =
  | "check-update"
  | "install"
  | "upgrade"
  | "import-local"
  | "cancel-task"
  | "enable"
  | "disable"
  | "start-gateway"
  | "sync-models"
  | "clean-conflicts";

export async function GET(req: Request) {
  const { searchParams } = new URL(req.url);
  const cwd = searchParams.get("cwd") ?? "";
  const taskOnly = searchParams.get("taskOnly") === "1";
  try {
    if (taskOnly) {
      return NextResponse.json({ task: getMagpieTaskSnapshot() });
    }
    if (cwd) {
      const refused = await cwdAccessRefusal(cwd);
      if (refused) return refused;
    }
    const status = await inspectMagpieStatus();
    return NextResponse.json({ status, task: getMagpieTaskSnapshot() });
  } catch (error) {
    return NextResponse.json({ error: errorMessage(error) }, { status: 500 });
  }
}

export async function POST(req: Request) {
  if (!isApiRequestAllowed(req)) {
    return NextResponse.json({ error: "Untrusted API request" }, { status: 403 });
  }
  if (!hasJsonContentType(req)) {
    return NextResponse.json({ error: "Content-Type must be application/json" }, { status: 415 });
  }

  try {
    const body = (await req.json()) as {
      action?: MagpiePluginAction;
      cwd?: string;
      sourcePath?: string;
      expectedSha256?: string;
    };
    const cwd = typeof body.cwd === "string" ? body.cwd : "";
    if (cwd) {
      const refused = await cwdAccessRefusal(cwd);
      if (refused) return refused;
    }

    switch (body.action) {
      case "check-update": {
        const status = await inspectMagpieStatus();
        const release = await checkMagpieLatestRelease({
          installedVersion: status.installedVersion,
        });
        return NextResponse.json({ status, release });
      }
      case "clean-conflicts": {
        const cleaned = await cleanMagpieConflicts({ cwd });
        const status = await inspectMagpieStatus();
        return NextResponse.json({
          status,
          cleanedCount: cleaned.cleanedCount,
          cleanedSources: cleaned.cleanedSources,
          message:
            cleaned.cleanedCount > 0
              ? `已卸载/清理 ${cleaned.cleanedCount} 项冲突或失效插件配置`
              : "未检测到冲突配置",
        });
      }
      case "install": {
        const task = startMagpieBackgroundTask("install", { cwd });
        const status = await inspectMagpieStatus();
        return NextResponse.json({ task, status }, { status: task.running ? 202 : 200 });
      }
      case "upgrade": {
        const task = startMagpieBackgroundTask("upgrade", { cwd });
        const status = await inspectMagpieStatus();
        return NextResponse.json({ task, status }, { status: task.running ? 202 : 200 });
      }
      case "cancel-task": {
        const task = cancelMagpieBackgroundTask();
        const status = await inspectMagpieStatus();
        return NextResponse.json({
          task,
          status,
          message: task.stage === "cancelled" ? "已取消当前安装任务" : "当前没有进行中的安装任务",
        });
      }
      case "import-local": {
        const sourcePath = typeof body.sourcePath === "string" ? body.sourcePath : "";
        const expectedSha256 = typeof body.expectedSha256 === "string" ? body.expectedSha256 : undefined;
        const res = await importLocalMagpieBinary({
          sourcePath,
          expectedSha256,
          cwd,
        });
        return NextResponse.json({ ...res, task: getMagpieTaskSnapshot() });
      }
      case "enable": {
        const status = await setMagpiePluginEnabled(true, { cwd });
        return NextResponse.json({
          status,
          message: "已启用 Magpie 智能路由网关接入",
        });
      }
      case "disable": {
        const status = await setMagpiePluginEnabled(false, { cwd });
        return NextResponse.json({
          status,
          message: "已暂停 Magpie 接入（本地账号与路由配置均完整保留）",
        });
      }
      case "start-gateway": {
        const started = await startMagpieGateway();
        const status = await inspectMagpieStatus();
        return NextResponse.json({
          status,
          online: started.online,
          message: started.message,
        });
      }
      case "sync-models": {
        const synced = await syncMagpieGatewayModelsToStore({ pruneRemovedModels: true });
        const status = await inspectMagpieStatus();
        return NextResponse.json({
          status,
          message: synced.online
            ? `已从本地网关同步 ${synced.syncedCount} 个模型与路由组`
            : "本地 3425 网关当前未在线，已保持现有模型配置",
        });
      }
      default:
        return NextResponse.json({ error: `Unsupported action: ${String(body.action)}` }, { status: 400 });
    }
  } catch (error) {
    return NextResponse.json({ error: errorMessage(error) }, { status: 500 });
  }
}

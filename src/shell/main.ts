import { app, dialog, ipcMain, Menu } from "electron";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { IPC_CHANNELS } from "../shared/ipc";
import type { ShellInfo } from "../shared/types";
import {
  APP_REQUIRED_FILES,
  APP_REQUIRED_FILES_DEV,
  appDirCandidates,
  missingAppFiles,
  readAppManifest,
  resolveAppDir,
  SHELL_VERSION,
  type AppDirCandidate,
} from "./app-dir";

/**
 * 驱动壳：打包后 exe 里只有这一层，负责定位并加载外部应用目录（app/）。
 * 业务代码（主进程 + 渲染层）都在外部目录里，
 * 因此后续版本更新与前端更新只需替换 app 目录，不需要重新封装 exe。
 */

const DEVELOPMENT_ROOT = resolve(__dirname, "..", "..");

function readTextFile(path: string): string | null {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return null;
  }
}

function describeMissing(candidates: AppDirCandidate[], required: readonly string[]): string {
  const lines = candidates.map((candidate) => {
    const missing = missingAppFiles(candidate.dir, existsSync, required);
    return `· ${candidate.dir}（${candidate.source}）\n  缺少：${missing.join("、")}`;
  });
  return lines.join("\n");
}

function reportFatal(title: string, detail: string): void {
  dialog.showErrorBox(title, detail);
  app.exit(1);
}

function bootstrap(): void {
  // 开发态前端由 Vite 提供，不要求 dist/index.html
  const required = process.env.ELECTRON_RENDERER_URL ? APP_REQUIRED_FILES_DEV : APP_REQUIRED_FILES;

  const candidates = appDirCandidates({
    envDir: process.env.AIWORKFLOW_APP_DIR,
    portableDir: process.env.PORTABLE_EXECUTABLE_DIR,
    execDir: dirname(process.execPath),
    resourcesPath: process.resourcesPath,
    developmentRoot: DEVELOPMENT_ROOT,
  });

  const resolved = resolveAppDir(candidates, existsSync, required);
  if (!resolved) {
    reportFatal(
      "AIWorkflow 无法启动",
      [
        "未找到可用的应用目录（app）。",
        "请把 app 目录放在 exe 同级，或设置环境变量 AIWORKFLOW_APP_DIR。",
        "",
        "已检查的位置：",
        describeMissing(candidates, required),
      ].join("\n"),
    );
    return;
  }

  const manifest = readAppManifest(resolved.dir, readTextFile);
  const info: ShellInfo = {
    // 不用 app.getVersion()：未打包时它返回 Electron 版本，会与驱动版本混淆
    shellVersion: SHELL_VERSION,
    electronVersion: process.versions.electron ?? "",
    appDir: resolved.dir,
    appVersion: manifest.version,
    appName: manifest.name,
  };

  ipcMain.handle(IPC_CHANNELS.shellGetInfo, () => info);

  // 外部主进程按自身 __dirname 解析 preload 与 dist，无需在此改写路径
  try {
    require(join(resolved.dir, "dist-electron", "main", "main.js"));
  } catch (error) {
    const message = error instanceof Error ? (error.stack ?? error.message) : String(error);
    reportFatal("AIWorkflow 应用目录加载失败", `目录：${resolved.dir}\n\n${message}`);
  }
}

void app.whenReady().then(() => {
  // 系统菜单栏（File / Edit / View / Window）不再需要，窗口 chrome 由渲染层自绘
  Menu.setApplicationMenu(null);
  bootstrap();
});

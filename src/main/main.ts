import { app, BrowserWindow, Menu } from "electron";
import { existsSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { ActionInterceptor } from "./action-interceptor";
import { ApprovalHub } from "./approval-hub";
import { createAppWindow, registerWindowIpc } from "./app-window";
import { AppDatabase } from "./database";
import { ElectronSecretCipher } from "./electron-cipher";
import {
  registerActionIpc,
  registerCcSwitchIpc,
  registerFileIpc,
  registerLlmIpc,
  registerManualIpc,
  registerPermissionIpc,
  registerQuotaIpc,
  registerRoleIpc,
  registerSettingsIpc,
  registerWorkflowIpc,
  registerWorkspaceIpc,
} from "./ipc";
import { LlmStageExecutor } from "./llm-stage-executor";
import { MockStageExecutor } from "./stage-executor";
import { WorkflowEngine } from "./workflow-engine";

let database: AppDatabase | undefined;
let approvals: ApprovalHub | undefined;

function broadcast(channel: string, payload: unknown): void {
  for (const window of BrowserWindow.getAllWindows()) {
    if (!window.isDestroyed()) window.webContents.send(channel, payload);
  }
}

/** 窗口图标：优先 ICO（Windows 多尺寸帧更锐利），打包后取 app/assets，开发态回退到 build */
function resolveWindowIcon(): string | undefined {
  const candidates = [
    join(__dirname, "../../assets/icon.ico"),
    join(__dirname, "../../assets/icon.png"),
    join(__dirname, "../../build/icon.ico"),
    join(__dirname, "../../build/icon.png"),
  ];
  return candidates.find((file) => existsSync(file));
}

function createWindow(): void {
  const icon = resolveWindowIcon();
  createAppWindow({
    preloadPath: join(__dirname, "../preload/preload.js"),
    rendererFile: join(__dirname, "../../dist/index.html"),
    ...(icon ? { icon } : {}),
    ...(process.env.ELECTRON_RENDERER_URL ? { rendererUrl: process.env.ELECTRON_RENDERER_URL } : {}),
  });
}

void app.whenReady().then(async () => {
  // 去掉系统菜单栏（File / Edit / View / Window），窗口 chrome 全部自绘
  Menu.setApplicationMenu(null);

  const databasePath = join(app.getPath("userData"), "aiworkflow.db");
  mkdirSync(dirname(databasePath), { recursive: true });
  const cipher = new ElectronSecretCipher();
  database = new AppDatabase(databasePath, cipher);
  // 旧版本只存了密钥、没有指纹；启动时补齐（失败不影响启动）
  await database.backfillKeyFingerprints().catch(() => undefined);
  registerSettingsIpc(database, cipher);
  registerRoleIpc(database);
  registerQuotaIpc(database, (state) => broadcast("quota:event", state));
  registerManualIpc();
  registerCcSwitchIpc(database);
  registerFileIpc();
  registerWorkspaceIpc(database);
  registerWindowIpc();

  // Step 4：动作拦截器（本地命令 / 搜索 / 抓取）与许可审批
  approvals = new ApprovalHub();
  approvals.onRequest((request) => broadcast("actions:approval", request));
  const interceptor = new ActionInterceptor(database, approvals);
  registerActionIpc(interceptor, approvals);
  registerPermissionIpc(database, interceptor, (state) => broadcast("permissions:event", state));

  // Step 5：OFF 档使用内置数据；其余档位按角色绑定真实调用模型（模式由 AI 程度推导）
  const engine = new WorkflowEngine(database, (mode, failStages) =>
    mode === "real"
      ? new LlmStageExecutor({
          database: database!,
          interceptor,
          onUsage: (state) => broadcast("quota:event", state),
        })
      : new MockStageExecutor({ delayMs: 260, failStages }),
    {
      // 剪贴板图片落盘到用户数据目录，随运行长期可追溯
      attachmentsDir: join(app.getPath("userData"), "attachments"),
      // 退回修改时由管理模型判断重做起点，这次调用也要计入额度
      onUsage: (state) => broadcast("quota:event", state),
    },
  );
  engine.onEvent((event) => broadcast("workflow:event", event));
  registerWorkflowIpc(engine);

  registerLlmIpc(database, (delta) => broadcast("llm:delta", delta), (state) =>
    broadcast("quota:event", state),
  );
  createWindow();

  app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") app.quit();
});

app.on("before-quit", () => {
  approvals?.rejectAll();
  approvals = undefined;
  database?.close();
  database = undefined;
});

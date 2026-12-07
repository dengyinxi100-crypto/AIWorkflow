import { BrowserWindow, ipcMain, type IpcMainInvokeEvent } from "electron";
import { IPC_CHANNELS } from "../shared/ipc";

export interface AppWindowOptions {
  preloadPath: string;
  /** 开发态由 Vite 提供的地址；缺省时加载 rendererFile */
  rendererUrl?: string;
  rendererFile: string;
  width?: number;
  height?: number;
  minWidth?: number;
  minHeight?: number;
  show?: boolean;
  /** 窗口/任务栏图标；缺省时 Windows 使用 exe 内嵌图标 */
  icon?: string;
}

/**
 * 创建无系统标题栏、无菜单栏的应用窗口。
 * 标题栏由渲染层自绘，最小化 / 最大化 / 关闭通过 IPC 驱动，
 * 这样窗口 chrome 与界面保持同一套视觉风格。
 */
export function createAppWindow(options: AppWindowOptions): BrowserWindow {
  const window = new BrowserWindow({
    width: options.width ?? 1440,
    height: options.height ?? 920,
    minWidth: options.minWidth ?? 1080,
    minHeight: options.minHeight ?? 700,
    title: "AIWorkflow",
    backgroundColor: "#11130f",
    show: options.show ?? false,
    frame: false,
    ...(options.icon ? { icon: options.icon } : {}),
    webPreferences: {
      preload: options.preloadPath,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });

  const emitState = (): void => {
    if (!window.isDestroyed()) {
      window.webContents.send(IPC_CHANNELS.windowState, { maximized: window.isMaximized() });
    }
  };
  window.on("maximize", emitState);
  window.on("unmaximize", emitState);

  window.once("ready-to-show", () => window.show());
  // 外部字体/网络慢时 ready-to-show 可能长时间不触发；兜底显示，避免用户看到"没有窗口"
  const showFallback = setTimeout(() => {
    if (!window.isDestroyed() && !window.isVisible()) window.show();
  }, 2000);
  window.once("closed", () => clearTimeout(showFallback));
  window.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  window.webContents.on("will-navigate", (event) => event.preventDefault());

  if (options.rendererUrl) {
    void window.loadURL(options.rendererUrl);
  } else {
    void window.loadFile(options.rendererFile);
  }

  return window;
}

/** 标题栏按钮的窗口控制；只作用于发起调用的那个窗口 */
export function registerWindowIpc(): void {
  const fromEvent = (event: IpcMainInvokeEvent): BrowserWindow | null =>
    BrowserWindow.fromWebContents(event.sender);

  ipcMain.handle(IPC_CHANNELS.windowMinimize, (event) => {
    fromEvent(event)?.minimize();
  });

  ipcMain.handle(IPC_CHANNELS.windowToggleMaximize, (event) => {
    const window = fromEvent(event);
    if (!window) return false;
    if (window.isMaximized()) window.unmaximize();
    else window.maximize();
    return window.isMaximized();
  });

  ipcMain.handle(IPC_CHANNELS.windowClose, (event) => {
    fromEvent(event)?.close();
  });

  ipcMain.handle(IPC_CHANNELS.windowGetState, (event) => ({
    maximized: fromEvent(event)?.isMaximized() ?? false,
  }));
}

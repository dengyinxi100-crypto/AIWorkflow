import { useCallback, useEffect, useState } from "react";
import type { RoleBindingState } from "../shared/roles";
import type { PermissionState, SettingsState } from "../shared/types";
import { ApprovalDialog } from "./components/ApprovalDialog";
import { BrandGlyph } from "./components/BrandGlyph";
import { HomePanel } from "./components/HomePanel";
import { SettingsPanel } from "./components/SettingsPanel";
import { TitleBar } from "./components/TitleBar";
import { WorkbenchPanel } from "./components/WorkbenchPanel";
import { ingestStreamEvent } from "./live-streams";

type View = "home" | "workbench" | "settings";

export default function App() {
  const [view, setView] = useState<View>("home");
  /** 工作台点「新建运行」时递增，强制重挂首页，得到真正的空白新对话 */
  const [homeVersion, setHomeVersion] = useState(0);
  const [settings, setSettings] = useState<SettingsState | null>(null);
  const [binding, setBinding] = useState<RoleBindingState | null>(null);
  const [permissions, setPermissions] = useState<PermissionState | null>(null);
  const [loadError, setLoadError] = useState("");

  const loadSettings = useCallback(async () => {
    setLoadError("");
    try {
      setSettings(await window.aiWorkflow.settings.getState());
    } catch (error) {
      setLoadError(error instanceof Error ? error.message : "无法读取本地配置");
    }
  }, []);

  useEffect(() => {
    void loadSettings();
  }, [loadSettings]);

  useEffect(() => {
    void window.aiWorkflow.roles
      .getState()
      .then(setBinding)
      .catch(() => setBinding(null));
  }, []);

  // 权限名单与 AI 程度由主进程广播，界面只订阅
  useEffect(() => {
    void window.aiWorkflow.permissions
      .getState()
      .then(setPermissions)
      .catch(() => setPermissions(null));
    return window.aiWorkflow.permissions.onChange(setPermissions);
  }, []);

  // 实时 token 流放在常驻的 App 层收集：切页面不会丢掉已输出内容
  useEffect(
    () =>
      window.aiWorkflow.workflow.onEvent((event) => {
        if (event.type === "stage-stream") ingestStreamEvent(event);
      }),
    [],
  );

  return (
    <div className="app-frame">
      <TitleBar />
      <div className="app-shell">
        <div className="ambient-grid" aria-hidden="true" />
        <aside className="sidebar reveal-item">
        <div className="brand-block">
          <div className="brand-mark" aria-hidden="true">
            <BrandGlyph />
          </div>
          <div>
            <div className="brand-name">AIWORKFLOW</div>
            <div className="brand-edition">LOCAL CONTROL / 0.1</div>
          </div>
        </div>

        <div className="sidebar-section-label">配置控制台</div>
        <nav className="primary-nav" aria-label="设置分类">
          <button
            className={`nav-item ${view === "home" ? "is-active" : ""}`}
            onClick={() => setView("home")}
            aria-current={view === "home" ? "page" : undefined}
            data-nav="home"
          >
            <span>首页</span>
            <span className="nav-count">CHAT</span>
          </button>
          <button
            className={`nav-item ${view === "workbench" ? "is-active" : ""}`}
            onClick={() => setView("workbench")}
            aria-current={view === "workbench" ? "page" : undefined}
            data-nav="workbench"
          >
            <span>工作台</span>
            <span className="nav-count">FLOW</span>
          </button>
          <button
            className={`nav-item ${view === "settings" ? "is-active" : ""}`}
            onClick={() => setView("settings")}
            aria-current={view === "settings" ? "page" : undefined}
            data-nav="settings"
          >
            <span>设置</span>
            <span className="nav-count">SYS</span>
          </button>
        </nav>

        <div className="sidebar-spacer" />
        <section className="system-readout" aria-label="本地运行状态">
          <div className="sidebar-section-label">系统状态</div>
          <div className="readout-row">
            <span>SQLite</span>
            <strong>{settings ? "已连接" : "连接中"}</strong>
          </div>
          <div className="readout-row">
            <span>密钥加密</span>
            <strong className={settings?.storage.encryptionAvailable ? "" : "text-danger"}>
              {settings ? (settings.storage.encryptionAvailable ? "系统级" : "不可用") : "检测中"}
            </strong>
          </div>
          <div className="readout-row">
            <span>运行阶段</span>
            <strong>STEP 07</strong>
          </div>
        </section>
        <div className="sidebar-footer">FOUNDATION BUILD<br />WINDOWS DESKTOP</div>
      </aside>

      <main className={`workspace ${view === "workbench" || view === "home" ? "is-workbench" : ""}`}>
        {loadError ? (
          <section className="fatal-state" role="alert">
            <span className="section-kicker">LOCAL RUNTIME / ERROR</span>
            <h1>无法连接本地服务</h1>
            <p>{loadError}</p>
            <button className="button button-primary" onClick={() => void loadSettings()}>重新读取</button>
          </section>
        ) : (
          <>
            {/* 首页常驻挂载：切到工作台或设置再回来时保留当前对话、输入与滚动位置 */}
            <div key={homeVersion} className={`home-view ${view === "home" ? "" : "is-hidden"}`}>
              <HomePanel
                active={view === "home"}
                binding={binding}
                aiLevel={permissions?.aiLevel ?? null}
                onAiLevelChange={(level) => {
                  void window.aiWorkflow.permissions
                    .setAiLevel(level)
                    .then(setPermissions)
                    .catch(() => undefined);
                }}
              />
            </div>
            {view === "workbench" && (
              <WorkbenchPanel
                binding={binding}
                aiLevel={permissions?.aiLevel ?? null}
                onNewRun={() => {
                  setHomeVersion((value) => value + 1);
                  setView("home");
                }}
              />
            )}
            {view === "settings" &&
              (!settings ? (
                <div className="loading-state" role="status">
                  <span className="loading-line" />
                  <span>正在装载本地配置</span>
                </div>
              ) : (
                <SettingsPanel
                  settings={settings}
                  permissions={permissions}
                  onSettingsChange={setSettings}
                  onBindingChange={setBinding}
                  onPermissionsChange={setPermissions}
                />
              ))}
          </>
        )}
      </main>
        <ApprovalDialog />
      </div>
    </div>
  );
}

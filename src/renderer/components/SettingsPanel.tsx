import { useState, type CSSProperties } from "react";
import type { PermissionState, SettingsState } from "../../shared/types";
import { InterceptorPanel } from "./InterceptorPanel";
import { LocalToolsPanel } from "./LocalToolsPanel";
import { PermissionPanel } from "./PermissionPanel";
import { RoleBindingPanel } from "./RoleBindingPanel";
import { SearchPanel } from "./SearchPanel";
import { EndpointPanel } from "./EndpointPanel";
import {
  COLOR_MODES,
  PALETTES,
  readAppearance,
  resolvedTheme,
  updateAppearance,
  type Appearance,
  type ColorMode,
  type PaletteId,
} from "../appearance";

type SettingsTab =
  | "appearance"
  | "endpoints"
  | "roles"
  | "search"
  | "permissions"
  | "interceptor"
  | "tools";

const TABS: { id: SettingsTab; label: string; hint: string }[] = [
  { id: "appearance", label: "外观", hint: "配色与深浅色" },
  { id: "endpoints", label: "模型接入", hint: "端点与密钥" },
  { id: "roles", label: "角色绑定", hint: "9 个角色与 manager" },
  { id: "search", label: "联网搜索", hint: "Tavily / Bing / 爬虫" },
  { id: "permissions", label: "AI 权限", hint: "四档与三份名单" },
  { id: "interceptor", label: "执行拦截", hint: "审批与执行日志" },
  { id: "tools", label: "本地工具", hint: "扫描与自动批准" },
];

const SETTINGS_TAB_KEY = "aiworkflow.settings.tab";

interface SettingsPanelProps {
  settings: SettingsState;
  permissions: PermissionState | null;
  onSettingsChange: (settings: SettingsState) => void;
  onBindingChange: (binding: import("../../shared/roles").RoleBindingState) => void;
  onPermissionsChange: (permissions: PermissionState) => void;
}

export function SettingsPanel({
  settings,
  permissions,
  onSettingsChange,
  onBindingChange,
  onPermissionsChange,
}: SettingsPanelProps) {
  // 记住上次停留的设置分页，避免每次进来都退回「外观」
  const [tab, setTab] = useState<SettingsTab>(() => {
    try {
      const saved = window.localStorage.getItem(SETTINGS_TAB_KEY);
      return TABS.some((item) => item.id === saved) ? (saved as SettingsTab) : "appearance";
    } catch {
      return "appearance";
    }
  });

  const selectTab = (next: SettingsTab) => {
    setTab(next);
    try {
      window.localStorage.setItem(SETTINGS_TAB_KEY, next);
    } catch {
      // 本地存储不可用时只保留本次会话
    }
  };
  const [appearance, setAppearance] = useState<Appearance>(() => readAppearance());

  const changeAppearance = (patch: Partial<Appearance>) => {
    setAppearance(updateAppearance(patch));
  };

  const systemLight = typeof window !== "undefined" && window.matchMedia("(prefers-color-scheme: light)").matches;

  return (
    <div className="panel-layout settings-panel">
      <header className="workspace-header reveal-item">
        <div>
          <h1>设置</h1>
        </div>
      </header>

      <div className="settings-layout">
        <nav className="settings-nav" aria-label="设置分类">
          {TABS.map((item) => (
            <button
              key={item.id}
              className={`settings-tab ${tab === item.id ? "is-active" : ""}`}
              onClick={() => selectTab(item.id)}
              aria-current={tab === item.id ? "page" : undefined}
              title={item.hint}
            >
              <span>{item.label}</span>
            </button>
          ))}
        </nav>

        <div className="settings-content">
          {tab === "appearance" && (
            <section className="appearance-panel" aria-labelledby="appearance-title">
              <h2 id="appearance-title">配色与模式</h2>

              <div className="appearance-group">
                <div>
                  <h3>深浅色模式</h3>
                  <p>深色、浅色，或跟随 Windows 系统设置。</p>
                </div>
                <div className="appearance-modes">
                  {COLOR_MODES.map((item) => (
                    <button
                      key={item.id}
                      className={`appearance-mode ${appearance.mode === item.id ? "is-active" : ""}`}
                      onClick={() => changeAppearance({ mode: item.id })}
                      title={item.hint}
                    >
                      {item.label}
                    </button>
                  ))}
                </div>
                <p className="appearance-note">
                  跟随系统当前解析为：{systemLight ? "浅色" : "深色"}（{resolvedTheme("system")}）。
                </p>
              </div>

              <div className="appearance-group">
                <div>
                  <h3>配色</h3>
                  <p>配色只影响强调色、选中态和主按钮，不改动布局。</p>
                </div>
                <div className="palette-grid">
                  {PALETTES.map((item) => (
                    <button
                      key={item.id}
                      className={`palette-card ${appearance.palette === item.id ? "is-active" : ""}`}
                      onClick={() => changeAppearance({ palette: item.id })}
                      style={{ "--palette-color": item.color } as CSSProperties}
                      aria-pressed={appearance.palette === item.id}
                    >
                      <i aria-hidden="true" />
                      <span>{item.label}</span>
                    </button>
                  ))}
                </div>
              </div>

              <div className="appearance-preview">
                <div className="appearance-preview-row">
                  <button className="button button-primary" type="button">主按钮</button>
                  <span className="wb-chip">选中态</span>
                  <span className="wb-badge is-running">运行中</span>
                  <span className="wb-badge is-awaiting_review">等待确认</span>
                </div>
              </div>
            </section>
          )}

          {tab === "endpoints" && (
            <EndpointPanel
              endpoints={settings.endpoints}
              databasePath={settings.storage.databasePath}
              onStateChange={onSettingsChange}
            />
          )}

          {tab === "search" && (
            <SearchPanel config={settings.searchConfig} onStateChange={onSettingsChange} />
          )}

          {tab === "tools" && (
            <LocalToolsPanel
              tools={settings.tools}
              onToolsChange={(tools) => onSettingsChange({ ...settings, tools })}
              onStateChange={onSettingsChange}
            />
          )}

          {tab === "roles" && (
            <RoleBindingPanel endpoints={settings.endpoints} onBindingChange={onBindingChange} />
          )}

          {tab === "interceptor" && <InterceptorPanel tools={settings.tools} />}

          {tab === "permissions" && (
            <PermissionPanel state={permissions} onStateChange={onPermissionsChange} />
          )}
        </div>
      </div>
    </div>
  );
}

export type { ColorMode, PaletteId };

import { useState } from "react";
import { TOOL_TEMPLATES } from "../../shared/tool-templates";
import type { LocalTool, SettingsState, ToolScanResult } from "../../shared/types";

interface LocalToolsPanelProps {
  tools: LocalTool[];
  onToolsChange(tools: LocalTool[]): void;
  onStateChange(state: SettingsState): void;
}

function readableError(error: unknown): string {
  if (error instanceof Error) return error.message.replace(/^Error invoking remote method '[^']+': Error: /, "");
  return "操作失败，请重试";
}

export function LocalToolsPanel({ tools, onToolsChange, onStateChange }: LocalToolsPanelProps) {
  const [scanning, setScanning] = useState(false);
  const [scanMeta, setScanMeta] = useState<{ durationMs: number; scannedAt: number } | null>(null);
  const [error, setError] = useState("");
  const [approvingId, setApprovingId] = useState("");
  const [busyId, setBusyId] = useState("");
  const [disablingAll, setDisablingAll] = useState(false);
  const [showMissing, setShowMissing] = useState(false);

  const byId = new Map(tools.map((tool) => [tool.id, tool]));
  const categories = Array.from(new Set(TOOL_TEMPLATES.map((template) => template.category)));
  const missing = TOOL_TEMPLATES.filter((template) => !byId.has(template.id));
  const autoCount = tools.filter((tool) => tool.autoApprove).length;
  const showGroups = tools.length > 0 || showMissing;

  const scan = async () => {
    setScanning(true);
    setError("");
    try {
      const result: ToolScanResult = await window.aiWorkflow.settings.scanTools();
      onToolsChange(result.tools);
      setScanMeta({ durationMs: result.durationMs, scannedAt: result.scannedAt });
    } catch (caught) {
      setError(readableError(caught));
    } finally {
      setScanning(false);
    }
  };

  const toggle = async (tool: LocalTool) => {
    setApprovingId(tool.id);
    setError("");
    try {
      onStateChange(await window.aiWorkflow.settings.setToolAutoApprove(tool.id, !tool.autoApprove));
    } catch (caught) {
      setError(readableError(caught));
    } finally {
      setApprovingId("");
    }
  };

  const disableAll = async () => {
    setDisablingAll(true);
    setError("");
    try {
      onStateChange(await window.aiWorkflow.settings.disableAllToolAutoApprove());
    } catch (caught) {
      setError(readableError(caught));
    } finally {
      setDisablingAll(false);
    }
  };

  const choosePath = async (id: string) => {
    setBusyId(id);
    setError("");
    try {
      const picked = await window.aiWorkflow.settings.pickToolPath(id);
      if (picked.canceled || !picked.path) return;
      onStateChange(await window.aiWorkflow.settings.setToolPath(id, picked.path));
    } catch (caught) {
      setError(readableError(caught));
    } finally {
      setBusyId("");
    }
  };

  const clearPath = async (id: string) => {
    setBusyId(id);
    setError("");
    try {
      onStateChange(await window.aiWorkflow.settings.setToolPath(id, null));
    } catch (caught) {
      setError(readableError(caught));
    } finally {
      setBusyId("");
    }
  };

  /** 展开未检测项并滚到第一个可手动绑定的工具 */
  const showManualBindings = () => {
    setShowMissing(true);
    window.setTimeout(() => {
      document.querySelector(".tool-row.is-missing")?.scrollIntoView({ block: "center" });
    }, 80);
  };

  return (
    <div className="panel-layout">
      <header className="workspace-header reveal-item">
        <div>
          <h1>本地工具</h1>
        </div>
        <div className="header-actions">
          {missing.length > 0 && (
            <button className="button button-secondary header-action" onClick={showManualBindings}>
              手动绑定
            </button>
          )}
          {autoCount > 0 && (
            <button className="button button-secondary header-action" onClick={() => void disableAll()} disabled={disablingAll}>
              {disablingAll ? "正在关闭" : "全部关闭自动执行"}
            </button>
          )}
          <button className="button button-primary header-action" onClick={() => void scan()} disabled={scanning}>
            {scanning ? "正在扫描" : scanMeta ? "重新扫描" : "扫描本机工具"}
          </button>
        </div>
      </header>

      <section className="metric-strip reveal-item" aria-label="工具统计">
        <div><span>已检测</span><strong>{String(tools.length).padStart(2, "0")}</strong></div>
        <div>
          <span>自动执行</span>
          <strong>{String(autoCount).padStart(2, "0")}</strong>
        </div>
        <div><span>未检测到</span><strong>{String(missing.length).padStart(2, "0")}</strong></div>
        <div className="metric-note">
          <span>上次扫描</span>
          <code>{scanMeta ? `${new Date(scanMeta.scannedAt).toLocaleTimeString()} · ${scanMeta.durationMs} ms` : tools.length > 0 ? "已载入历史结果" : "尚未扫描"}</code>
        </div>
      </section>

      {error && <div className="inline-message is-error" role="alert">{error}</div>}

      {!showGroups && !scanning && (
        <section className="tool-empty reveal-item">
          <span className="empty-code">TOOLCHAIN / STANDBY</span>
          <h2>等待首次扫描</h2>
          <p>扫描只会读取安装目录和 PATH，不会启动或修改任何软件；扫描不到的也可以直接手动绑定。</p>
          <div className="tool-empty-actions">
            <button className="button button-primary" onClick={() => void scan()}>开始扫描</button>
            <button className="button button-secondary" onClick={showManualBindings}>手动绑定工具</button>
          </div>
        </section>
      )}

      {scanning && tools.length === 0 && (
        <div className="inline-message reveal-item" role="status">正在扫描本机工具…</div>
      )}

      {showGroups && (
        <div className="tool-groups">
          {categories.map((category) => {
            const inCategory = TOOL_TEMPLATES.filter((template) => template.category === category);
            return (
              <section key={category} className="tool-group reveal-item" aria-labelledby={`group-${category}`}>
                <div className="section-heading-row">
                  <h2 id={`group-${category}`}>{category}</h2>
                  <span>{inCategory.filter((template) => byId.has(template.id)).length} / {inCategory.length}</span>
                </div>
                <div className="tool-table">
                  {inCategory.map((template) => {
                    const tool = byId.get(template.id);
                    if (!tool && !showMissing) return null;
                    const manual = tool?.manual === true;
                    const stale = tool !== undefined && tool.exists === false;
                    return (
                      <div key={template.id} className={`tool-row ${tool ? "" : "is-missing"} ${stale ? "is-stale" : ""}`}>
                        <span className="tool-type">{tool ? tool.type.toUpperCase() : "—"}</span>
                        <div className="tool-main">
                          <strong>
                            {template.name}
                            {manual && <span className="tool-badge">手动绑定</span>}
                            {stale && <span className="tool-badge is-danger">路径失效</span>}
                          </strong>
                          <code title={tool?.path ?? "未检测到"}>{tool?.path ?? "未在常见目录和 PATH 中检测到"}</code>
                          <div className="tool-row-links">
                            {tool ? (
                              <>
                                <button
                                  className="file-action"
                                  onClick={() => void choosePath(template.id)}
                                  disabled={busyId === template.id}
                                >
                                  {stale ? "重新选择" : manual ? "更换路径" : "手动指定"}
                                </button>
                                {manual && (
                                  <button
                                    className="file-action"
                                    onClick={() => void clearPath(template.id)}
                                    disabled={busyId === template.id}
                                  >
                                    清除绑定
                                  </button>
                                )}
                              </>
                            ) : (
                              <button
                                className="file-action"
                                onClick={() => void choosePath(template.id)}
                                disabled={busyId === template.id}
                              >
                                手动选择可执行文件
                              </button>
                            )}
                          </div>
                        </div>
                        {tool ? (
                          <label className="toggle-control tool-toggle">
                            <input
                              type="checkbox"
                              checked={tool.autoApprove}
                              disabled={approvingId === tool.id}
                              onChange={() => void toggle(tool)}
                            />
                            <span className="toggle-track" aria-hidden="true" />
                            <span><strong>自动执行</strong><small>{tool.autoApprove ? "调用时不再逐次确认" : "每次调用需确认"}</small></span>
                          </label>
                        ) : (
                          <span className="tool-missing-label">未检测</span>
                        )}
                      </div>
                    );
                  })}
                </div>
              </section>
            );
          })}
          {!showMissing && missing.length > 0 && (
            <button className="button button-quiet show-missing" onClick={showManualBindings}>
              显示未检测到的 {missing.length} 项（可手动绑定）
            </button>
          )}
        </div>
      )}
    </div>
  );
}

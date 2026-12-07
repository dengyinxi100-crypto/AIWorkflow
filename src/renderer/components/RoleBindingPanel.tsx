import { useCallback, useEffect, useState } from "react";
import { createPortal } from "react-dom";
import {
  ROLE_DEFINITIONS,
  type RoleBindingState,
  type RoleCustomization,
  type RoleDefinition,
  type RoleId,
} from "../../shared/roles";
import type { ApiEndpoint } from "../../shared/types";
import { ROLE_PROMPTS } from "../../shared/prompts";

interface RoleBindingPanelProps {
  endpoints: ApiEndpoint[];
  onBindingChange(state: RoleBindingState): void;
}

const STYLE_PRESETS = [
  { label: "默认", value: "" },
  { label: "严谨", value: "严谨：先给结论，再列依据，主动指出风险与假设" },
  { label: "简洁", value: "简洁：少客套，优先表格与清单，能一句话说清就不展开" },
  { label: "创意", value: "创意：先发散多个方案，再收敛推荐" },
  { label: "批判", value: "批判：以审查者视角挑错，优先列反例、风险与边界" },
  { label: "教学", value: "教学：解释关键步骤和原因，照顾新手" },
];

function readableError(error: unknown): string {
  if (error instanceof Error) return error.message.replace(/^Error invoking remote method '[^']+': Error: /, "");
  return "操作失败，请重试";
}

export function RoleBindingPanel({ endpoints, onBindingChange }: RoleBindingPanelProps) {
  const [state, setState] = useState<RoleBindingState | null>(null);
  const [available, setAvailable] = useState<ApiEndpoint[]>(endpoints);
  const [error, setError] = useState("");
  const [savingRole, setSavingRole] = useState<RoleId | "">("");
  const [customizations, setCustomizations] = useState<RoleCustomization[]>([]);
  const [editingRole, setEditingRole] = useState<RoleDefinition | null>(null);
  const [styleDraft, setStyleDraft] = useState("");
  const [promptDraft, setPromptDraft] = useState("");
  const [promptBusy, setPromptBusy] = useState(false);
  const [promptError, setPromptError] = useState("");
  /** 有运行在跑时锁定角色绑定，避免同一个运行中途换模型 */
  const [locked, setLocked] = useState(false);

  const load = useCallback(async () => {
    setError("");
    try {
      const [next, settings, customizationList] = await Promise.all([
        window.aiWorkflow.roles.getState(),
        window.aiWorkflow.settings.getState(),
        window.aiWorkflow.roles.listCustomizations(),
      ]);
      setState(next);
      setAvailable(settings.endpoints);
      setCustomizations(customizationList);
      onBindingChange(next);
    } catch (caught) {
      setError(readableError(caught));
    }
  }, [onBindingChange]);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    setAvailable(endpoints);
  }, [endpoints]);

  useEffect(() => {
    let alive = true;
    const check = () => {
      void window.aiWorkflow.workflow
        .hasActive()
        .then((value) => {
          if (alive) setLocked(value);
        })
        .catch(() => {
          if (alive) setLocked(false);
        });
    };
    check();
    const timer = window.setInterval(check, 2000);
    return () => {
      alive = false;
      window.clearInterval(timer);
    };
  }, []);

  const bind = async (role: RoleId, endpointId: string | null) => {
    if (locked) {
      setError("运行执行中，暂时不能更改角色绑定；等运行结束或取消后再改");
      return;
    }
    setSavingRole(role);
    setError("");
    try {
      const next = await window.aiWorkflow.roles.bind(role, endpointId);
      setState(next);
      onBindingChange(next);
    } catch (caught) {
      setError(readableError(caught));
    } finally {
      setSavingRole("");
    }
  };

  const openCustomization = (definition: RoleDefinition) => {
    const current = customizations.find((item) => item.role === definition.id);
    setEditingRole(definition);
    setStyleDraft(current?.style ?? "");
    setPromptDraft(current?.customPrompt ?? "");
    setPromptError("");
  };

  const saveCustomization = async (clear = false) => {
    if (!editingRole) return;
    if (locked) {
      setPromptError("运行执行中，暂时不能修改角色");
      return;
    }
    setPromptBusy(true);
    setPromptError("");
    try {
      const next = await window.aiWorkflow.roles.saveCustomization(editingRole.id, {
        style: clear ? "" : styleDraft,
        customPrompt: clear ? "" : promptDraft,
      });
      setCustomizations(next);
      setEditingRole(null);
      setStyleDraft("");
      setPromptDraft("");
    } catch (caught) {
      setPromptError(readableError(caught));
    } finally {
      setPromptBusy(false);
    }
  };

  const blocking = state?.issues.filter((issue) => issue.level === "blocking") ?? [];  const warnings = state?.issues.filter((issue) => issue.level === "warning") ?? [];
  const boundCount = state?.bindings.filter((binding) => binding.endpointId).length ?? 0;
  return (
    <div className="panel-layout">
      <header className="workspace-header reveal-item">
        <div>
          <h1>角色绑定</h1>
        </div>
        <div className={`network-state ${state?.runnable ? "is-active" : ""}`}>
          <span className="status-dot" />
          {state ? (state.runnable ? "可以运行" : "运行被拦截") : "检测中"}
        </div>
      </header>

      <section className="metric-strip reveal-item" aria-label="绑定统计">
        <div><span>已绑定</span><strong>{String(boundCount).padStart(2, "0")}</strong></div>
        <div><span>角色总数</span><strong>{String(ROLE_DEFINITIONS.length).padStart(2, "0")}</strong></div>
        <div><span>阻断问题</span><strong className={blocking.length > 0 ? "text-danger" : ""}>{String(blocking.length).padStart(2, "0")}</strong></div>
        <div className="metric-note">
          <span>可用端点</span>
          <code>{available.filter((endpoint) => endpoint.enabled).length} / {available.length}</code>
        </div>
      </section>

      {locked && (
        <div className="inline-message is-warn" role="status">
          运行执行中，角色绑定暂时锁定；等运行结束或取消后再改。
        </div>
      )}
      {error && <div className="inline-message is-error" role="alert">{error}</div>}
      {blocking.map((issue) => (
        <div key={`${issue.role}-${issue.message}`} className="inline-message is-error" role="alert">
          {issue.message}
        </div>
      ))}
      {warnings.map((issue) => (
        <div key={`${issue.role}-${issue.message}`} className="inline-message" role="status">
          {issue.message}
        </div>
      ))}

      <section className="role-table reveal-item" aria-label="角色与端点绑定">
        <div className="role-row role-head">
          <span>角色</span>
          <span>职责与依赖能力</span>
          <span>绑定端点</span>
        </div>
        {ROLE_DEFINITIONS.map((definition, index) => {
          const binding = state?.bindings.find((item) => item.role === definition.id);
          const customization = customizations.find((item) => item.role === definition.id);
          const hasCustomization = Boolean(customization?.style || customization?.customPrompt);
          const options = available.filter(
            (endpoint) => endpoint.enabled || endpoint.id === binding?.endpointId,
          );
          return (
            <div
              key={definition.id}
              className={`role-row ${definition.required ? "is-required" : ""} ${binding?.endpointId ? "is-bound" : ""}`}
            >
              <div className="role-identity">
                <span className="role-index">{String(index + 1).padStart(2, "0")}</span>
                <div>
                  <strong>{definition.name}</strong>
                  <code>{definition.id}</code>
                  <button
                    className={`role-prompt-button ${hasCustomization ? "has-custom" : ""}`}
                    onClick={() => openCustomization(definition)}
                    disabled={locked}
                    title={locked ? "运行执行中，暂时不能修改角色" : "调整该角色的提示词与表达风格"}
                  >
                    {hasCustomization ? "已个性 · 编辑" : "提示词 / 风格"}
                  </button>
                </div>
                {definition.required && <span className="role-badge">必配</span>}
              </div>
              <div className="role-duty">
                <p>{definition.duty}</p>
                {definition.capabilities.length > 0 && (
                  <div className="role-capabilities">
                    {definition.capabilities.map((capability) => (
                      <span key={capability}>{capability}</span>
                    ))}
                  </div>
                )}
              </div>
              <div className="role-binding">
                <label className="field">
                  <select
                    value={binding?.endpointId ?? ""}
                    disabled={locked || savingRole === definition.id || available.length === 0}
                    onChange={(event) => void bind(definition.id, event.target.value || null)}
                    aria-label={`${definition.name} 绑定端点`}
                  >
                    <option value="">未绑定</option>
                    {options.map((endpoint) => (
                      <option key={endpoint.id} value={endpoint.id}>
                        {endpoint.model} · {endpoint.provider}
                        {endpoint.keyFingerprint ? ` · #${endpoint.keyFingerprint}` : ""}
                        {endpoint.enabled ? "" : "（已停用）"}
                      </option>
                    ))}
                  </select>
                </label>
                <small>
                  {available.length === 0
                    ? "请先在「模型接入」中添加端点"
                    : binding?.endpointId
                      ? binding.endpointLabel ?? "已绑定"
                      : definition.required
                        ? "必须绑定后才能运行"
                        : "未绑定时该阶段无法真实调用"}
                </small>
              </div>
            </div>
          );
        })}
      </section>

      {editingRole &&
        createPortal(
          <div
            className="app-modal-backdrop"
            role="dialog"
            aria-modal="true"
            aria-labelledby="role-custom-title"
            onClick={(event) => {
              if (event.target === event.currentTarget && !promptBusy) setEditingRole(null);
            }}
          >
            <div className="app-modal role-custom-modal">
              <header className="role-custom-head">
                <div>
                  <span className="section-kicker">ROLE PERSONALITY</span>
                  <h2 id="role-custom-title">{editingRole.name}</h2>
                  <p>
                    <code>{editingRole.id}</code> · {editingRole.duty}
                  </p>
                </div>
                <button className="app-modal-close" onClick={() => setEditingRole(null)} disabled={promptBusy}>
                  关闭
                </button>
              </header>

              <details className="role-default-prompt">
                <summary>查看内置角色设定</summary>
                <pre>{ROLE_PROMPTS[editingRole.id]}</pre>
              </details>

              <label className="role-custom-field">
                <span>表达风格</span>                <input
                  value={styleDraft}
                  onChange={(event) => setStyleDraft(event.target.value)}
                  maxLength={500}
                  placeholder="例如：严谨、先结论后依据、主动指出风险"
                />
              </label>
              <div className="role-style-presets">
                {STYLE_PRESETS.map((preset) => (
                  <button
                    key={preset.label}
                    className={`role-style-preset ${styleDraft === preset.value ? "is-active" : ""}`}
                    onClick={() => setStyleDraft(preset.value)}
                    type="button"
                  >
                    {preset.label}
                  </button>
                ))}
              </div>

              <label className="role-custom-field">
                <span>该角色的额外提示词</span>
                <textarea
                  value={promptDraft}
                  onChange={(event) => setPromptDraft(event.target.value)}
                  maxLength={4000}
                  rows={8}
                  placeholder="只写这个角色特有的要求，例如：输出前先列出 3 个风险；接口契约必须给出错误码；文案保持短句。"
                />
              </label>

              <p className="role-custom-hint">
                个性化只作用于该角色的阶段提示词；不会覆盖输出 JSON 契约、安全规则和工具权限。留空即恢复默认。
              </p>
              {promptError && <div className="inline-message is-error" role="alert">{promptError}</div>}
              <div className="role-custom-actions">
                <button className="button button-primary" onClick={() => void saveCustomization()} disabled={promptBusy}>
                  {promptBusy ? "保存中" : "保存"}
                </button>
                <button className="button button-secondary" onClick={() => void saveCustomization(true)} disabled={promptBusy}>
                  恢复默认
                </button>
                <button className="button button-secondary" onClick={() => setEditingRole(null)} disabled={promptBusy}>
                  取消
                </button>
              </div>
            </div>
          </div>,
          document.body,
        )}
    </div>
  );
}


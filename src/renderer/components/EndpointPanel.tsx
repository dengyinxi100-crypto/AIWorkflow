import { useEffect, useMemo, useState } from "react";
import { API_PROVIDER_LABELS, DEFAULT_BASE_URLS } from "../../shared/labels";
import {
  VENDOR_BY_ID,
  VENDOR_CATALOG,
  autoMatchVendor,
  detectEndpointProtocol,
  matchVendorsByApiKey,
  matchVendorsByBaseUrl,
  matchVendorsByModel,
  normalizeEndpointBaseUrl,
  resolveVendorName,
  searchVendorModels,
  type VendorDefinition,
} from "../../shared/provider-catalog";
import {
  type ApiEndpoint,
  type ApiEndpointInput,
  type CcSwitchScanResult,
  type ConnectionTestResult,
  type RemoteModel,
  type SettingsState,
} from "../../shared/types";
import { SearchableSelect, type SelectOption } from "./SearchableSelect";

interface EndpointPanelProps {
  endpoints: ApiEndpoint[];
  databasePath: string;
  onStateChange(state: SettingsState): void;
}

const REGION_LABELS: Record<VendorDefinition["region"], string> = {
  domestic: "国内供应商",
  international: "国际供应商",
  local: "本地部署",
};

function emptyEndpoint(): ApiEndpointInput {
  return {
    provider: "openai",
    baseUrl: DEFAULT_BASE_URLS.openai,
    model: "",
    apiKey: "",
    supportsReasoning: false,
    enabled: true,
  };
}

function endpointDraft(endpoint: ApiEndpoint): ApiEndpointInput {
  return {
    id: endpoint.id,
    provider: endpoint.provider,
    baseUrl: endpoint.baseUrl,
    model: endpoint.model,
    apiKey: "",
    supportsReasoning: endpoint.supportsReasoning,
    enabled: endpoint.enabled,
  };
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message.replace(/^Error invoking remote method '[^']+': Error: /, "");
  return "操作失败，请检查配置后重试";
}

function vendorIdOf(baseUrl: string): string {
  return matchVendorsByBaseUrl(baseUrl)[0]?.vendor.id ?? "";
}

export function EndpointPanel({ endpoints, databasePath, onStateChange }: EndpointPanelProps) {
  const initial = useMemo(() => endpoints[0], [endpoints]);
  const [draft, setDraft] = useState<ApiEndpointInput>(() =>
    initial ? endpointDraft(initial) : emptyEndpoint(),
  );
  const [dirty, setDirty] = useState(false);
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [showKey, setShowKey] = useState(false);
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");
  const [testResult, setTestResult] = useState<ConnectionTestResult | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [matchNote, setMatchNote] = useState("");
  const [remoteModels, setRemoteModels] = useState<RemoteModel[]>([]);
  const [modelNote, setModelNote] = useState("");
  const [loadingModels, setLoadingModels] = useState(false);
  const [ccswitch, setCcswitch] = useState<CcSwitchScanResult | null>(null);
  const [ccswitchOpen, setCcswitchOpen] = useState(false);
  const [ccswitchSelected, setCcswitchSelected] = useState<Set<string>>(new Set());
  const [ccswitchBusy, setCcswitchBusy] = useState(false);
  const [ccswitchNotice, setCcswitchNotice] = useState("");

  const selected = endpoints.find((endpoint) => endpoint.id === draft.id);
  const enabledCount = endpoints.filter((endpoint) => endpoint.enabled).length;
  const vendorId = vendorIdOf(draft.baseUrl);
  const vendor = vendorId ? VENDOR_BY_ID[vendorId] : undefined;
  const duplicateKeyEndpoint =
    selected?.keyFingerprint
      ? endpoints.find(
          (endpoint) => endpoint.id !== selected.id && endpoint.keyFingerprint === selected.keyFingerprint,
        )
      : undefined;
  const protocolDetection = useMemo(
    () =>
      detectEndpointProtocol({
        baseUrl: draft.baseUrl,
        apiKey: draft.apiKey ?? "",
        model: draft.model,
      }),
    [draft.baseUrl, draft.apiKey, draft.model],
  );

  // 协议自适应：已知供应商或旧的 custom 配置自动改成实际兼容协议；明确选择的未知兼容代理保持不动
  useEffect(() => {
    if (!protocolDetection.vendor && draft.provider !== "custom") return;
    if (draft.provider === protocolDetection.protocol) return;
    setDraft((current) => ({ ...current, provider: protocolDetection.protocol }));
    setDirty(true);
  }, [protocolDetection, draft.provider]);

  // 页面自行拉取最新配置，避免使用应用启动时的旧快照
  useEffect(() => {
    let cancelled = false;
    void window.aiWorkflow.settings
      .getState()
      .then((next) => {
        if (!cancelled) onStateChange(next);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [onStateChange]);

  // Base URL、协议或端点 ID 变化后，之前拉取的模型列表可能已失效
  useEffect(() => {
    setRemoteModels([]);
    setModelNote("");
  }, [draft.baseUrl, draft.provider, draft.id]);

  // 正在编辑的端点已被删除时，改为新建，避免保存时报错
  useEffect(() => {
    if (!draft.id) return;
    if (endpoints.some((endpoint) => endpoint.id === draft.id)) return;
    setDraft((current) => ({ ...current, id: undefined }));
    setDirty(true);
  }, [draft.id, endpoints]);

  const resetFeedback = () => {
    setNotice("");
    setError("");
    setTestResult(null);
  };

  const selectEndpoint = (endpoint: ApiEndpoint) => {
    if (dirty && !window.confirm("当前修改尚未保存，确定切换吗？")) return;
    setDraft(endpointDraft(endpoint));
    setDirty(false);
    setMatchNote("");
    setConfirmDelete(false);
    resetFeedback();
  };

  const createEndpoint = () => {
    if (endpoints.length >= 10) return;
    if (dirty && !window.confirm("当前修改尚未保存，确定新建端点吗？")) return;
    setDraft(emptyEndpoint());
    setDirty(false);
    setMatchNote("");
    setConfirmDelete(false);
    resetFeedback();
  };

  const update = <K extends keyof ApiEndpointInput>(key: K, value: ApiEndpointInput[K]) => {
    setDraft((current) => ({ ...current, [key]: value }));
    setDirty(true);
    setNotice("");
    setTestResult(null);
  };

  /** 应用供应商：写入协议与标准地址；clearModel 用于显式切换供应商时清空不匹配的模型 */
  const applyVendor = (next: VendorDefinition, options: { clearModel?: boolean; reason?: string } = {}) => {
    setDraft((current) => ({
      ...current,
      provider: next.protocol,
      baseUrl: next.baseUrl,
      model: options.clearModel ? "" : current.model,
    }));
    setDirty(true);
    setMatchNote(options.reason ?? `已匹配到 ${next.name}`);
  };

  const handleVendorChange = (value: string) => {
    if (value === "custom") {
      setDraft((current) => ({ ...current, baseUrl: "", provider: "openai" }));
      setMatchNote("自定义接口：请自行填写 Base URL，协议会按地址自动识别");
      setDirty(true);
      return;
    }
    const next = VENDOR_BY_ID[value];
    if (next) applyVendor(next, { clearModel: true });
  };

  const handleBaseUrlChange = (value: string) => {
    setDraft((current) => ({ ...current, baseUrl: value }));
    setDirty(true);
    setNotice("");
    setTestResult(null);

    const matches = matchVendorsByBaseUrl(value);
    const first = matches[0];
    if (!first) {
      setMatchNote("");
      return;
    }
    // 只填了主机名时补全为标准地址；保留用户填写的域名区域（Kimi 国内/国际、DashScope 国际站等）
    let completed = value.trim();
    try {
      const url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(completed) ? completed : `https://${completed}`);
      if (url.pathname === "/" && !url.search) {
        const vendorPath = new URL(first.vendor.baseUrl).pathname;
        completed = `${url.origin}${vendorPath === "/" ? "" : vendorPath}`;
      }
    } catch {
      // 地址不合法时不做补全
    }
    completed = normalizeEndpointBaseUrl(completed);
    setDraft((current) => ({ ...current, baseUrl: completed }));
    setMatchNote(`已根据地址自动匹配：${first.vendor.name}`);
  };

  const handleApiKeyChange = (value: string) => {
    setDraft((current) => ({ ...current, apiKey: value }));
    setDirty(true);
    setNotice("");
    setTestResult(null);

    // 地址已经指向明确供应商时，不因密钥前缀改写
    if (matchVendorsByBaseUrl(draft.baseUrl).length > 0) return;
    const matches = matchVendorsByApiKey(value);
    const first = matches[0];
    if (first && first.confidence === "high") {
      applyVendor(first.vendor, { reason: `已根据密钥前缀自动匹配：${first.vendor.name}` });
    }
  };

  const handleModelChange = (value: string) => {
    setDraft((current) => ({ ...current, model: value }));
    setDirty(true);
    setNotice("");
    setTestResult(null);

    if (!value.trim()) return;
    const matches = matchVendorsByModel(value);
    const first = matches[0];
    if (first && first.confidence === "high" && first.vendor.id !== vendorId) {
      applyVendor(first.vendor, { reason: `已根据模型名自动匹配：${first.vendor.name}` });
    }
  };

  const handleModelSelect = (option: SelectOption) => {
    const payloadVendorId = typeof option.payload === "string" ? option.payload : "";
    const next = payloadVendorId ? VENDOR_BY_ID[payloadVendorId] : undefined;
    if (next && next.id !== vendorId) {
      applyVendor(next, { reason: `已切换到 ${next.name}（模型 ${option.value}）` });
    }
    const model = option.value;
    const reasoning = remoteModels.find((item) => item.id === model)?.reasoning;
    if (reasoning !== undefined) {
      setDraft((current) => ({ ...current, model, supportsReasoning: reasoning }));
    }
  };

  const runAutoMatch = () => {
    const match = autoMatchVendor({ baseUrl: draft.baseUrl, apiKey: draft.apiKey ?? "", model: draft.model });
    if (!match) {
      setMatchNote("未能在内置目录中匹配到供应商，请手动选择或直接填写");
      return;
    }
    applyVendor(match.vendor, { reason: `自动匹配：${match.vendor.name}（${match.reason}）` });
  };

  const openCcSwitch = async () => {
    setCcswitchBusy(true);
    setCcswitchNotice("");
    setError("");
    try {
      const result = await window.aiWorkflow.ccswitch.scan();
      setCcswitch(result);
      setCcswitchSelected(
        new Set(result.candidates.filter((candidate) => !candidate.duplicate && candidate.model).map((candidate) => candidate.id)),
      );
      setCcswitchOpen(true);
    } catch (caught) {
      setError(errorMessage(caught));
    } finally {
      setCcswitchBusy(false);
    }
  };

  const toggleCcSwitchCandidate = (id: string) => {
    setCcswitchSelected((current) => {
      const next = new Set(current);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const toggleAllCcSwitch = () => {
    if (!ccswitch) return;
    const selectable = ccswitch.candidates.filter((candidate) => !candidate.duplicate && candidate.model);
    setCcswitchSelected((current) =>
      current.size >= selectable.length ? new Set() : new Set(selectable.map((candidate) => candidate.id)),
    );
  };

  const importCcSwitch = async () => {
    if (!ccswitch || ccswitchSelected.size === 0) return;
    setCcswitchBusy(true);
    setCcswitchNotice("");
    setError("");
    try {
      const result = await window.aiWorkflow.ccswitch.import([...ccswitchSelected]);
      const next = await window.aiWorkflow.settings.getState();
      onStateChange(next);
      const reasons = result.skipped
        .slice(0, 3)
        .map((item) => `${item.name}：${item.reason}`)
        .join("；");
      setCcswitchNotice(
        `已导入 ${result.imported.length} 个端点${result.skipped.length > 0 ? `，跳过 ${result.skipped.length} 个${reasons ? `（${reasons}）` : ""}` : ""}。`,
      );
      setNotice(`已从 CC Switch 导入 ${result.imported.length} 个端点`);
      setCcswitchSelected(new Set());
    } catch (caught) {
      setError(errorMessage(caught));
    } finally {
      setCcswitchBusy(false);
    }
  };

  const loadModels = async () => {
    if (!draft.baseUrl.trim()) {
      setModelNote("请先填写 Base URL");
      return;
    }
    setLoadingModels(true);
    setModelNote("");
    try {
      const result = await window.aiWorkflow.settings.listModels({
        provider: draft.provider,
        baseUrl: draft.baseUrl,
        ...(draft.apiKey ? { apiKey: draft.apiKey } : {}),
        ...(draft.id ? { endpointId: draft.id } : {}),
      });
      setRemoteModels(result.models);
      setModelNote(`${result.message}${result.latencyMs ? ` · ${result.latencyMs} ms` : ""}`);
    } catch (caught) {
      setRemoteModels([]);
      setModelNote(errorMessage(caught));
    } finally {
      setLoadingModels(false);
    }
  };

  const save = async () => {
    setSaving(true);
    resetFeedback();
    try {
      const previousIds = new Set(endpoints.map((endpoint) => endpoint.id));
      const next = await window.aiWorkflow.settings.saveEndpoint(draft);
      const saved = draft.id
        ? next.endpoints.find((endpoint) => endpoint.id === draft.id)
        : next.endpoints.find((endpoint) => !previousIds.has(endpoint.id));
      onStateChange(next);
      if (saved) setDraft(endpointDraft(saved));
      setDirty(false);
      setNotice("端点配置已加密保存");
    } catch (caught) {
      setError(errorMessage(caught));
    } finally {
      setSaving(false);
    }
  };

  const testConnection = async () => {
    setTesting(true);
    setError("");
    setTestResult(null);
    try {
      setTestResult(await window.aiWorkflow.settings.testEndpoint(draft));
    } catch (caught) {
      setError(errorMessage(caught));
    } finally {
      setTesting(false);
    }
  };

  const remove = async () => {
    if (!draft.id) return;
    setSaving(true);
    setError("");
    try {
      const next = await window.aiWorkflow.settings.deleteEndpoint(draft.id);
      onStateChange(next);
      setDraft(next.endpoints[0] ? endpointDraft(next.endpoints[0]) : emptyEndpoint());
      setDirty(false);
      setConfirmDelete(false);
      setMatchNote("");
      setNotice("端点已删除");
    } catch (caught) {
      setError(errorMessage(caught));
    } finally {
      setSaving(false);
    }
  };

  const vendorOptions = useMemo<SelectOption[]>(
    () => [
      ...VENDOR_CATALOG.map((item) => ({
        value: item.id,
        label: item.name,
        hint: item.baseUrl,
        group: REGION_LABELS[item.region],
        badge: API_PROVIDER_LABELS[item.protocol],
      })),
      {
        value: "custom",
        label: "自定义兼容接口",
        hint: "自行填写 Base URL 与协议",
        group: "其他",
      },
    ],
    [],
  );

  const modelOptions = useMemo<SelectOption[]>(() => {
    const options: SelectOption[] = [];
    const seen = new Set<string>();
    const push = (option: SelectOption) => {
      if (seen.has(option.value)) return;
      seen.add(option.value);
      options.push(option);
    };

    if (remoteModels.length > 0) {
      for (const model of remoteModels) {
        push({
          value: model.id,
          label: model.id,
          hint: model.label || model.ownedBy || undefined,
          group: `供应商现有模型（${remoteModels.length}）`,
          badge: model.reasoning ? "推理" : undefined,
        });
      }
    }

    if (vendor) {
      for (const model of vendor.models) {
        push({
          value: model.id,
          label: model.id,
          hint: model.label,
          group: `内置目录 · ${vendor.name}`,
          badge: model.reasoning ? "推理" : undefined,
        });
      }
    }

    const keyword = draft.model.trim();
    if (keyword.length >= 2) {
      for (const hit of searchVendorModels(keyword, { limit: 24 })) {
        if (hit.vendor.id === vendorId) continue;
        push({
          value: hit.model.id,
          label: hit.model.id,
          hint: [hit.model.label, hit.vendor.name].filter(Boolean).join(" · "),
          group: "其他供应商",
          badge: hit.model.reasoning ? "推理" : undefined,
          payload: hit.vendor.id,
        });
      }
    }

    return options;
  }, [remoteModels, vendor, vendorId, draft.model]);

  return (
    <div className="panel-layout">
      <header className="workspace-header reveal-item">
        <div>
          <h1>模型接入</h1>
        </div>
        <div className="header-actions">
          <button
            className="button button-secondary header-action"
            onClick={() => void openCcSwitch()}
            disabled={ccswitchBusy || endpoints.length >= 10}
            title={endpoints.length >= 10 ? "已达到 10 个端点上限" : "从 CC Switch 只读导入供应商"}
          >
            {ccswitchBusy ? "读取中" : "从 CC Switch 导入"}
          </button>
          <button
            className="button button-primary header-action"
            onClick={createEndpoint}
            disabled={endpoints.length >= 10}
            title={endpoints.length >= 10 ? "已达到 10 个端点上限" : "新增 API 端点"}
          >
            新增端点 <span aria-hidden="true">＋</span>
          </button>
        </div>
      </header>

      {ccswitchOpen && ccswitch && (
        <section className="ccswitch-panel reveal-item" aria-labelledby="ccswitch-title">
          <div className="section-heading-row">
            <div>
              <span className="section-kicker">CC SWITCH IMPORT</span>
              <h2 id="ccswitch-title">从 CC Switch 导入供应商</h2>
            </div>
            <button className="button button-quiet" onClick={() => setCcswitchOpen(false)}>关闭</button>
          </div>
          <p className="ccswitch-path">
            只读数据库：<code>{ccswitch.path}</code>
          </p>
          {ccswitchNotice && <div className="inline-message is-success" role="status">{ccswitchNotice}</div>}
          {!ccswitch.found ? (
            <div className="inline-message is-error" role="alert">{ccswitch.message}</div>
          ) : (
            <>
              <div className="ccswitch-toolbar">
                <label className="ccswitch-select-all">
                  <input
                    type="checkbox"
                    checked={
                      ccswitch.candidates.filter((candidate) => !candidate.duplicate && candidate.model).length > 0 &&
                      ccswitchSelected.size >=
                        ccswitch.candidates.filter((candidate) => !candidate.duplicate && candidate.model).length
                    }
                    onChange={toggleAllCcSwitch}
                  />
                  全选可导入项
                </label>
                <span className="field-note">{ccswitch.message}</span>
              </div>
              <div className="ccswitch-list">
                {ccswitch.candidates.map((candidate) => {
                  const disabled = candidate.duplicate || !candidate.model;
                  return (
                    <label key={candidate.id} className={`ccswitch-row ${disabled ? "is-disabled" : ""}`}>
                      <input
                        type="checkbox"
                        checked={ccswitchSelected.has(candidate.id)}
                        disabled={disabled}
                        onChange={() => toggleCcSwitchCandidate(candidate.id)}
                      />
                      <span className="ccswitch-main">
                        <strong>{candidate.name}</strong>
                        <small>{candidate.appType} · {candidate.protocol}</small>
                      </span>
                      <code className="ccswitch-url" title={candidate.baseUrl}>{candidate.baseUrl}</code>
                      <span className="ccswitch-model">
                        {candidate.model || "缺少模型"}
                        {candidate.modelInferred ? " · 推断" : ""}
                      </span>
                      <span className={`ccswitch-key ${candidate.hasApiKey ? "is-ready" : ""}`}>
                        {candidate.hasApiKey ? "有密钥" : "无密钥"}
                      </span>
                      {candidate.duplicate && <span className="ccswitch-tag">已存在</span>}
                    </label>
                  );
                })}
                {ccswitch.candidates.length === 0 && (
                  <div className="inline-message" role="status">没有可导入的供应商。</div>
                )}
              </div>
              <div className="form-actions ccswitch-actions">
                <button
                  className="button button-primary"
                  onClick={() => void importCcSwitch()}
                  disabled={ccswitchBusy || ccswitchSelected.size === 0}
                >
                  {ccswitchBusy ? "正在导入" : `导入选中（${ccswitchSelected.size}）`}
                </button>
                <span className="field-note">
                  只读 CC Switch 数据，不会修改对方；密钥会写入本应用独立的加密字段。
                </span>
              </div>
            </>
          )}
        </section>
      )}

      <section className="metric-strip reveal-item" aria-label="端点统计">
        <div><span>已配置</span><strong>{String(endpoints.length).padStart(2, "0")}</strong></div>
        <div><span>运行中</span><strong>{String(enabledCount).padStart(2, "0")}</strong></div>
        <div><span>剩余槽位</span><strong>{String(10 - endpoints.length).padStart(2, "0")}</strong></div>
        <div className="metric-note"><span>存储位置</span><code title={databasePath}>本机 SQLite / 加密密钥字段</code></div>
      </section>

      <div className="endpoint-grid reveal-item">
        <section className="endpoint-list-section" aria-labelledby="endpoint-list-title">
          <div className="section-heading-row">
            <h2 id="endpoint-list-title">端点序列</h2>
            <span>{endpoints.length} / 10</span>
          </div>
          {endpoints.length === 0 ? (
            <div className="empty-state">
              <span className="empty-code">NO SIGNAL</span>
              <h3>尚未接入模型</h3>
              <p>从右侧填写首个模型端点，保存后会出现在这里。</p>
            </div>
          ) : (
            <div className="endpoint-list">
              {endpoints.map((endpoint, index) => (
                <button
                  key={endpoint.id}
                  className={`endpoint-card ${selected?.id === endpoint.id ? "is-selected" : ""}`}
                  onClick={() => selectEndpoint(endpoint)}
                >
                  <span className="endpoint-number">{String(index + 1).padStart(2, "0")}</span>
                  <span className="endpoint-card-body">
                    <span className="endpoint-provider">{resolveVendorName(endpoint.baseUrl, endpoint.provider)}</span>
                    <strong>{endpoint.model}</strong>
                    <span className="endpoint-url">{endpoint.baseUrl}</span>
                    <span className="endpoint-key">
                      {endpoint.hasApiKey
                        ? `密钥独立保存${endpoint.keyFingerprint ? ` · #${endpoint.keyFingerprint}` : ""}`
                        : "未保存密钥"}
                    </span>
                  </span>
                  <span className={`endpoint-state ${endpoint.enabled ? "is-enabled" : ""}`}>
                    {endpoint.enabled ? "启用" : "停用"}
                  </span>
                </button>
              ))}
            </div>
          )}
          <div className="list-legend"><span className="status-dot is-online" />状态与密钥已持久化</div>
        </section>

        <section className="editor-section" aria-labelledby="editor-title">
          <div className="section-heading-row">
            <div>
              <span className="section-kicker">{draft.id ? "EDIT CHANNEL" : "NEW CHANNEL"}</span>
              <h2 id="editor-title">{draft.id ? "编辑端点" : "配置首个端点"}</h2>
            </div>
            <span className={`config-badge ${selected?.hasApiKey ? "is-ready" : ""}`}>
              {selected?.hasApiKey
                ? `密钥已保存${selected.keyFingerprint ? ` · #${selected.keyFingerprint}` : ""}`
                : "等待密钥"}
            </span>
          </div>

          <form onSubmit={(event) => { event.preventDefault(); void save(); }}>
            <div className="form-grid two-columns">
              <label className="field">
                <span>供应商</span>
                <SearchableSelect
                  value={vendorId || "custom"}
                  options={vendorOptions}
                  onChange={handleVendorChange}
                  freeText={false}
                  renderValue={(id) => (id === "custom" ? "自定义兼容接口" : VENDOR_BY_ID[id]?.name ?? id)}
                  ariaLabel="供应商"
                  placeholder="搜索供应商名称或地址"
                  emptyText="没有匹配的供应商"
                  hint={vendor?.note}
                />
              </label>
              <div className="field">
                <span>请求协议（自动识别）</span>
                <div className="protocol-readout" title={protocolDetection.reason}>
                  <strong>{API_PROVIDER_LABELS[draft.provider]}</strong>
                  <small>{protocolDetection.reason}</small>
                </div>
              </div>
            </div>

            <label className="field">
              <span>模型名称</span>
              <div className="model-picker">
                <SearchableSelect
                  value={draft.model}
                  options={modelOptions}
                  onChange={handleModelChange}
                  onSelect={handleModelSelect}
                  ariaLabel="模型名称"
                  placeholder="输入或搜索模型，例如 gpt-4o-mini"
                  emptyText="没有匹配项，可直接使用当前输入"
                  required
                />
                <button
                  type="button"
                  className="button button-secondary"
                  onClick={() => void loadModels()}
                  disabled={loadingModels || saving}
                >
                  {loadingModels ? "拉取中" : "拉取供应商模型"}
                </button>
              </div>
              {modelNote && <small className="field-note">{modelNote}</small>}
            </label>

            <label className="field">
              <span>Base URL</span>
              <input
                type="url"
                value={draft.baseUrl}
                onChange={(event) => handleBaseUrlChange(event.target.value)}
                placeholder="https://api.example.com/v1"
                required
              />
            </label>

            <label className="field">
              <span>API Key</span>
              <div className="secret-input">
                <input
                  type={showKey ? "text" : "password"}
                  value={draft.apiKey ?? ""}
                  onChange={(event) => handleApiKeyChange(event.target.value)}
                  placeholder={selected?.hasApiKey ? "留空则保留已保存的密钥" : "输入服务商提供的 API Key"}
                  autoComplete="new-password"
                />
                <button type="button" onClick={() => setShowKey((visible) => !visible)} aria-label={showKey ? "隐藏 API Key" : "显示 API Key"}>
                  {showKey ? "隐藏" : "显示"}
                </button>
              </div>
              <small className="field-note">
                每个端点独立加密保存，一份 Key 只作用于当前端点；编辑时留空会保留原 Key。
                {selected?.keyFingerprint ? ` 指纹 #${selected.keyFingerprint}` : ""}
              </small>
              {duplicateKeyEndpoint && (
                <small className="field-note text-danger">
                  此 Key 与「{duplicateKeyEndpoint.model}」指纹相同；需要独立计费或隔离时请换一把 Key。
                </small>
              )}
            </label>

            <div className="match-bar">
              <span className={`match-state ${vendor ? "is-matched" : ""}`}>
                {vendor ? `当前供应商：${vendor.name}` : "未匹配内置供应商（可正常使用）"}
              </span>
              <button type="button" className="button button-quiet" onClick={runAutoMatch}>自动匹配</button>
            </div>
            {matchNote && <div className="inline-message" role="status">{matchNote}</div>}

            <div className="toggle-row">
              <label className="toggle-control">
                <input
                  type="checkbox"
                  checked={draft.supportsReasoning}
                  onChange={(event) => update("supportsReasoning", event.target.checked)}
                />
                <span className="toggle-track" aria-hidden="true" />
                <span><strong>推理能力</strong><small>此模型支持 reasoning 输出</small></span>
              </label>
              <label className="toggle-control">
                <input
                  type="checkbox"
                  checked={draft.enabled}
                  onChange={(event) => update("enabled", event.target.checked)}
                />
                <span className="toggle-track" aria-hidden="true" />
                <span><strong>启用端点</strong><small>允许后续角色绑定使用</small></span>
              </label>
            </div>

            {error && <div className="inline-message is-error" role="alert">{error}</div>}
            {notice && <div className="inline-message is-success" role="status">{notice}</div>}
            {testResult && (
              <div className={`inline-message ${testResult.ok ? "is-success" : "is-error"}`} role="status">
                <strong>{testResult.ok ? "连接正常" : "连接未通过"}</strong>
                <span>{testResult.message} · {testResult.latencyMs} ms</span>
              </div>
            )}

            {confirmDelete && (
              <div className="delete-confirmation" role="alert">
                <strong>确认删除当前端点？</strong>
                <span>此操作只删除该模型配置，不影响其他数据。</span>
                <div>
                  <button type="button" className="button button-danger" onClick={() => void remove()}>确认删除</button>
                  <button type="button" className="button button-quiet" onClick={() => setConfirmDelete(false)}>取消</button>
                </div>
              </div>
            )}

            <div className="form-actions">
              <button type="submit" className="button button-primary" disabled={saving || !dirty}>
                {saving ? "正在保存" : dirty ? "保存配置" : "配置已保存"}
              </button>
              <button type="button" className="button button-secondary" onClick={() => void testConnection()} disabled={testing || saving}>
                {testing ? "正在测试" : "测试连接"}
              </button>
              {draft.id && <button type="button" className="button button-quiet danger-action" onClick={() => setConfirmDelete(true)} disabled={saving}>删除端点</button>}
            </div>
          </form>
        </section>
      </div>
    </div>
  );
}

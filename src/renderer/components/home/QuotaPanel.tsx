import { useCallback, useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { API_PROVIDER_LABELS } from "../../../shared/labels";
import { ROLE_DEFINITION_MAP } from "../../../shared/roles";
import type { BalanceEntry, EndpointQuota, ProviderBalance, QuotaState } from "../../../shared/types";

interface QuotaPanelProps {
  quota: QuotaState | null;
  onSetQuota(endpointId: string, quotaTokens: number): Promise<void>;
  onResetUsage(endpointId: string): Promise<void>;
  onSaveBalanceConfig(endpointId: string, config: string): Promise<void>;
}

const BALANCE_TTL_MS = 5 * 60_000;

const CUSTOM_BALANCE_SAMPLE = `({
  request: {
    url: "{{baseUrl}}/v1/usage",
    method: "GET",
    headers: { "Authorization": "Bearer {{apiKey}}" }
  },
  extractor: function(response) {
    const remaining = response?.remaining ?? response?.quota?.remaining ?? response?.balance;
    const unit = response?.unit ?? response?.quota?.unit ?? "USD";
    return {
      isValid: response?.is_active ?? response?.isValid ?? true,
      remaining,
      unit
    };
  }
})`;

function formatTokens(value: number): string {
  return value.toLocaleString("zh-CN");
}

function formatMoney(entry: BalanceEntry): string {
  const symbol = entry.unit === "CNY" ? "¥" : entry.unit === "USD" ? "$" : `${entry.unit} `;
  return `${symbol}${(entry.remaining ?? 0).toFixed(2)}`;
}

/** 本地 token 预算状态：低于 20% 提醒，耗尽告警 */
function localLevel(item: EndpointQuota): "none" | "ok" | "low" | "empty" {
  if (item.quotaTokens <= 0) return "none";
  if (item.remainingTokens === 0) return "empty";
  return item.usedRatio !== null && item.usedRatio >= 0.8 ? "low" : "ok";
}

const LEVEL_LABELS: Record<ReturnType<typeof localLevel>, string> = {
  none: "未设预算",
  ok: "预算充足",
  low: "预算将尽",
  empty: "预算耗尽",
};

function balanceSummary(balance: ProviderBalance | undefined): string {
  if (!balance) return "正在查询官方余额";
  if (!balance.supported) return "该供应商未提供官方余额接口";
  if (!balance.success) return "未查询到余额";
  if (balance.entries.length === 0) return "余额接口没有返回金额";
  return balance.entries.map((entry) => formatMoney(entry)).join(" / ");
}

export function QuotaPanel({ quota, onSetQuota, onResetUsage, onSaveBalanceConfig }: QuotaPanelProps) {
  const [editing, setEditing] = useState("");
  const [draft, setDraft] = useState("");
  const [busyId, setBusyId] = useState("");
  const [error, setError] = useState("");
  const [balances, setBalances] = useState<Record<string, ProviderBalance>>({});
  const [checking, setChecking] = useState<Record<string, boolean>>({});
  const [refreshing, setRefreshing] = useState(false);
  const [configEndpoint, setConfigEndpoint] = useState<EndpointQuota | null>(null);
  const [configDraft, setConfigDraft] = useState("");
  const [configBusy, setConfigBusy] = useState(false);
  const [configError, setConfigError] = useState("");

  const items = quota?.endpoints ?? [];
  const endpointIds = items.map((item) => item.endpointId).join(",");

  const checkOne = useCallback(async (endpointId: string) => {
    setChecking((current) => ({ ...current, [endpointId]: true }));
    try {
      const next = await window.aiWorkflow.quota.checkBalance(endpointId);
      setBalances((current) => ({ ...current, [endpointId]: next }));
    } catch (caught) {
      setBalances((current) => ({
        ...current,
        [endpointId]: {
          supported: true,
          success: false,
          entries: [],
          error: caught instanceof Error ? caught.message : "余额查询失败",
          fetchedAt: Date.now(),
        },
      }));
    } finally {
      setChecking((current) => ({ ...current, [endpointId]: false }));
    }
  }, []);

  // 进入额度栏或新增端点时自动查询；5 分钟内不重复请求
  useEffect(() => {
    for (const item of items) {
      const cached = balances[item.endpointId];
      if (!cached || Date.now() - cached.fetchedAt > BALANCE_TTL_MS) {
        void checkOne(item.endpointId);
      }
    }
    // 只依赖端点 ID 列表；balances 由查询自己更新，避免循环触发
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [endpointIds, checkOne]);

  const refreshAll = async () => {
    setRefreshing(true);
    setError("");
    try {
      await Promise.all(items.map((item) => checkOne(item.endpointId)));
    } finally {
      setRefreshing(false);
    }
  };

  const openConfig = (item: EndpointQuota) => {
    setConfigEndpoint(item);
    setConfigDraft(item.balanceConfig || "");
    setConfigError("");
  };

  const saveConfig = async (config: string) => {
    if (!configEndpoint) return;
    setConfigBusy(true);
    setConfigError("");
    try {
      await onSaveBalanceConfig(configEndpoint.endpointId, config);
      const endpointId = configEndpoint.endpointId;
      setConfigEndpoint(null);
      setConfigDraft("");
      await checkOne(endpointId);
    } catch (caught) {
      setConfigError(caught instanceof Error ? caught.message : "保存余额查询配置失败");
    } finally {
      setConfigBusy(false);
    }
  };

  const commit = async (endpointId: string) => {
    const value = Number(draft);
    if (!Number.isFinite(value) || value < 0) {
      setError("额度上限必须是不小于 0 的数字");
      return;
    }
    setBusyId(endpointId);
    setError("");
    try {
      await onSetQuota(endpointId, Math.round(value));
      setEditing("");
      setDraft("");
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "保存额度失败");
    } finally {
      setBusyId("");
    }
  };

  const reset = async (endpointId: string) => {
    setBusyId(endpointId);
    setError("");
    try {
      await onResetUsage(endpointId);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "清零失败");
    } finally {
      setBusyId("");
    }
  };

  return (
    <aside className="home-side" aria-label="AI 团队与额度">
      <header className="home-side-head">
        <span className="wb-kicker">AI 团队 · 剩余额度</span>
        <div className="home-side-head-actions">
          <span className="wb-mono">{items.length} 个模型</span>
          <button className="file-action" onClick={() => void refreshAll()} disabled={refreshing || items.length === 0}>
            {refreshing ? "查询中" : "刷新余额"}
          </button>
        </div>
      </header>

      <div className="home-side-body">
        {error && <div className="wb-alert is-error" role="alert">{error}</div>}

        {items.length === 0 ? (
          <p className="wb-hint" data-testid="quota-empty">
            还没有接入模型。先到「模型接入」添加端点，再在「角色绑定」分配给各 AI 角色。
          </p>
        ) : (
          items.map((item) => {
            const balance = balances[item.endpointId];
            const isChecking = checking[item.endpointId] === true;
            const local = localLevel(item);
            const moneyLevel: ReturnType<typeof localLevel> | null = balance?.success && balance.entries.length > 0
              ? balance.entries.some((entry) => (entry.remaining ?? 0) <= 0)
                ? "empty"
                : balance.entries.some((entry) => (entry.remaining ?? 0) < 1)
                  ? "low"
                  : "ok"
              : null;
            const level = moneyLevel ?? local;
            const isEditing = editing === item.endpointId;
            const percent = item.usedRatio === null ? 0 : Math.round(item.usedRatio * 100);
            const badge = isChecking
              ? "查询余额中"
              : balance?.success
                ? balance.valid === false
                  ? "Key 无效"
                  : balance.entries.length > 0
                    ? `${balance.custom ? "自定义余额" : "余额"} ${balanceSummary(balance)}`
                    : "无余额金额"
                : balance && !balance.supported
                  ? "无余额接口"
                  : balance && !balance.success
                    ? "余额查询失败"
                    : LEVEL_LABELS[local];
            return (
              <section key={item.endpointId} className={`quota-card is-${level}`}>
                <div className="quota-card-head">
                  <div>
                    <strong>{item.model}</strong>
                    <span>
                      {API_PROVIDER_LABELS[item.provider]}
                      {item.enabled ? "" : " · 已停用"}
                    </span>
                  </div>
                  <span className={`quota-level is-${level}`}>{badge}</span>
                </div>

                <div className="quota-roles">
                  {item.roles.length > 0 ? (
                    item.roles.map((role) => (
                      <span key={role} className="quota-role">{ROLE_DEFINITION_MAP[role].name}</span>
                    ))
                  ) : (
                    <span className="quota-role is-idle">未分配角色</span>
                  )}
                </div>

                <div className={`quota-balance ${moneyLevel ?? "is-none"}`}>
                  <div>
                    <span className="quota-balance-label">
                      {balance?.custom ? "自定义余额查询" : "官方账户余额"}
                    </span>
                    <strong>{isChecking ? "查询中…" : balanceSummary(balance)}</strong>
                    {balance?.custom && <small>使用 CC Switch 格式的自定义 request / extractor</small>}
                    {balance?.valid === false && <small>extractor 返回 isValid=false，请检查 Key 状态</small>}
                    {balance?.success && balance.entries.some((entry) => entry.total !== null) && (
                      <small>
                        {balance.entries.map((entry) => {
                          const symbol = entry.unit === "CNY" ? "¥" : entry.unit === "USD" ? "$" : `${entry.unit} `;
                          return entry.total === null
                            ? ""
                            : `总额 ${symbol}${entry.total.toFixed(2)} / 已用 ${symbol}${(entry.used ?? 0).toFixed(2)}`;
                        }).filter(Boolean).join("；")}
                      </small>
                    )}
                    {!isChecking && balance && !balance.supported && (
                      <small>CC Switch 支持 DeepSeek / StepFun / 硅基流动 / OpenRouter / Novita / 小米 MiMo / 智谱</small>
                    )}
                    {!isChecking && balance && balance.supported && !balance.success && balance.error && (
                      <small>{balance.error}</small>
                    )}
                  </div>
                  <div className="quota-balance-actions">
                    <button className="file-action" onClick={() => openConfig(item)}>
                      自定义
                    </button>
                    <button
                      className="file-action"
                      onClick={() => void checkOne(item.endpointId)}
                      disabled={isChecking}
                    >
                      刷新
                    </button>
                  </div>
                </div>

                <div className="quota-meter" role="progressbar" aria-valuenow={percent} aria-valuemin={0} aria-valuemax={100}>
                  <i style={{ width: `${percent}%` }} />
                </div>

                <div className="quota-numbers">
                  <span>
                    本地已用 <strong>{formatTokens(item.usedTokens)}</strong>
                    {item.quotaTokens > 0 ? ` / ${formatTokens(item.quotaTokens)}` : ""} token
                  </span>
                  <span className="quota-remaining">
                    {item.remainingTokens === null
                      ? "预算剩余：未设置"
                      : `预算剩余 ${formatTokens(item.remainingTokens)}`}
                  </span>
                </div>

                <div className="quota-meta">
                  <span>调用 {item.callCount} 次</span>
                  {item.estimatedCallCount > 0 && (
                    <span title="供应商未返回 usage，这些调用按字符估算">
                      其中 {item.estimatedCallCount} 次为估算
                    </span>
                  )}
                </div>

                {isEditing ? (
                  <div className="quota-editor">
                    <input
                      type="number"
                      min={0}
                      step={10000}
                      value={draft}
                      placeholder="额度上限（token）"
                      onChange={(event) => setDraft(event.target.value)}
                      aria-label={`${item.model} 额度上限`}
                    />
                    <button
                      className="wb-button is-primary"
                      onClick={() => void commit(item.endpointId)}
                      disabled={busyId === item.endpointId}
                    >
                      保存
                    </button>
                    <button className="wb-button" onClick={() => { setEditing(""); setDraft(""); }}>
                      取消
                    </button>
                  </div>
                ) : (
                  <div className="quota-actions">
                    <button
                      className="wb-button"
                      onClick={() => {
                        setEditing(item.endpointId);
                        setDraft(item.quotaTokens > 0 ? String(item.quotaTokens) : "");
                        setError("");
                      }}
                    >
                      {item.quotaTokens > 0 ? "调整预算" : "设置预算"}
                    </button>
                    <button
                      className="wb-button"
                      onClick={() => void reset(item.endpointId)}
                      disabled={busyId === item.endpointId || item.usedTokens === 0}
                    >
                      用量清零
                    </button>
                  </div>
                )}
              </section>
            );
          })
        )}
      </div>

      {items.length > 0 && (
        <footer className="home-side-foot">
          <span>合计本地已用 {formatTokens(quota?.totalUsedTokens ?? 0)} token</span>
          {(quota?.totalQuotaTokens ?? 0) > 0 && (
            <span>合计预算 {formatTokens(quota?.totalQuotaTokens ?? 0)}</span>
          )}
        </footer>
      )}

      {configEndpoint &&
        createPortal(
          <div
            className="app-modal-backdrop"
            role="dialog"
            aria-modal="true"
            aria-labelledby="balance-config-title"
            onClick={(event) => {
              if (event.target === event.currentTarget && !configBusy) setConfigEndpoint(null);
            }}
          >
            <div className="app-modal balance-config-modal">
              <header className="balance-config-head">
                <div>
                  <span className="section-kicker">CUSTOM BALANCE QUERY</span>
                  <h2 id="balance-config-title">自定义余额查询 · {configEndpoint.model}</h2>
                  <p>兼容 CC Switch 的 request / extractor 配置；地址和请求头里可用 {"{{baseUrl}}"}、{"{{apiKey}}"}、{"{{model}}"}。</p>
                </div>
                <button className="app-modal-close" onClick={() => setConfigEndpoint(null)} disabled={configBusy}>
                  关闭
                </button>
              </header>
              <textarea
                className="balance-config-editor"
                value={configDraft}
                onChange={(event) => setConfigDraft(event.target.value)}
                spellCheck={false}
                placeholder={CUSTOM_BALANCE_SAMPLE}
                aria-label="自定义余额查询配置"
              />
              <p className="balance-config-hint">
                extractor 返回 <code>{"{ remaining, unit, isValid }"}</code>。内置支持的供应商会优先使用这里的手写配置；留空并保存会恢复内置检测。
              </p>
              {configError && <div className="inline-message is-error" role="alert">{configError}</div>}
              <div className="balance-config-actions">
                <button className="button button-secondary" onClick={() => setConfigDraft(CUSTOM_BALANCE_SAMPLE)} disabled={configBusy}>
                  填入 MoMo 示例
                </button>
                <button className="button button-primary" onClick={() => void saveConfig(configDraft)} disabled={configBusy}>
                  {configBusy ? "保存中" : "保存并查询"}
                </button>
                <button
                  className="button button-secondary"
                  onClick={() => void saveConfig("")}
                  disabled={configBusy || !configEndpoint.balanceConfig}
                >
                  清除配置
                </button>
                <button className="button button-secondary" onClick={() => setConfigEndpoint(null)} disabled={configBusy}>
                  取消
                </button>
              </div>
            </div>
          </div>,
          document.body,
        )}
    </aside>
  );
}

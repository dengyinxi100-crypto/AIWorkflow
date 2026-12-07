import { useState } from "react";
import { SEARCH_PROVIDER_LABELS } from "../../shared/labels";
import {
  SEARCH_PROVIDERS,
  type PageFetchResult,
  type SearchConfig,
  type SearchConfigInput,
  type SearchRunResult,
  type SettingsState,
} from "../../shared/types";

interface SearchPanelProps {
  config: SearchConfig;
  onStateChange(state: SettingsState): void;
}

function readableError(error: unknown): string {
  if (error instanceof Error) return error.message.replace(/^Error invoking remote method '[^']+': Error: /, "");
  return "操作失败，请检查配置";
}

export function SearchPanel({ config, onStateChange }: SearchPanelProps) {
  const [draft, setDraft] = useState<SearchConfigInput>({
    provider: config.provider,
    apiKey: "",
    maxResults: config.maxResults,
    enabled: config.enabled,
  });
  const [dirty, setDirty] = useState(false);
  const [saving, setSaving] = useState(false);
  const [showKey, setShowKey] = useState(false);
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");

  const [query, setQuery] = useState("");
  const [running, setRunning] = useState<"test" | "search" | null>(null);
  const [result, setResult] = useState<SearchRunResult | null>(null);
  const [page, setPage] = useState<PageFetchResult | null>(null);
  const [fetching, setFetching] = useState(false);

  const canReuseKey = config.provider === draft.provider && config.hasApiKey;
  const isCrawler = draft.provider === "puppeteer";

  const update = <K extends keyof SearchConfigInput>(key: K, value: SearchConfigInput[K]) => {
    setDraft((current) => ({ ...current, [key]: value }));
    setDirty(true);
    setNotice("");
  };

  const save = async () => {
    setSaving(true);
    setError("");
    setNotice("");
    try {
      const next = await window.aiWorkflow.settings.saveSearchConfig(draft);
      onStateChange(next);
      setDraft((current) => ({ ...current, apiKey: "" }));
      setDirty(false);
      setNotice("联网搜索配置已保存，现在可以测试搜索");
    } catch (caught) {
      setError(readableError(caught));
    } finally {
      setSaving(false);
    }
  };

  const executeSearch = async (mode: "test" | "search") => {
    if (mode === "search" && !query.trim()) {
      setError("请输入搜索关键词");
      return;
    }
    setRunning(mode);
    setError("");
    setResult(null);
    setPage(null);
    try {
      const next = mode === "test"
        ? await window.aiWorkflow.settings.testSearch()
        : await window.aiWorkflow.settings.search(query.trim());
      setResult(next);
      if (mode === "search") setQuery(next.query);
    } catch (caught) {
      setError(readableError(caught));
    } finally {
      setRunning(null);
    }
  };

  const fetchPage = async (url: string) => {
    setFetching(true);
    setPage(null);
    setError("");
    try {
      setPage(await window.aiWorkflow.settings.fetchPage(url));
    } catch (caught) {
      setError(readableError(caught));
    } finally {
      setFetching(false);
    }
  };

  return (
    <div className="panel-layout search-layout">
      <header className="workspace-header reveal-item">
        <div>
          <h1>联网搜索</h1>
        </div>
        <div className={`network-state ${draft.enabled ? "is-active" : ""}`}>
          <span className="status-dot" />
          {draft.enabled ? "配置启用" : "配置停用"}
        </div>
      </header>

      <div className="search-workbench reveal-item">
        <section className="provider-rail" aria-labelledby="provider-rail-title">
          <span className="section-kicker">INPUT CHANNELS</span>
          <h2 id="provider-rail-title">选择检索通道</h2>
          <div className="provider-options">
            {SEARCH_PROVIDERS.map((provider, index) => (
              <button
                key={provider}
                className={draft.provider === provider ? "is-selected" : ""}
                onClick={() => update("provider", provider)}
              >
                <span>{String(index + 1).padStart(2, "0")}</span>
                <strong>{SEARCH_PROVIDER_LABELS[provider]}</strong>
                <small>{provider === "puppeteer" ? "无需密钥" : "API 密钥接入"}</small>
              </button>
            ))}
          </div>
        </section>

        <section className="search-editor" aria-labelledby="search-editor-title">
          <section className="search-console" aria-labelledby="live-search-title">
            <span className="section-kicker">LIVE SEARCH</span>
            <h2 id="live-search-title" className="console-title">实时检索</h2>
            <label className="field">
              <span>搜索关键词</span>
              <input
                value={query}
                onChange={(event) => setQuery(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === "Enter") void executeSearch("search");
                }}
                placeholder="例如：小红书 竞品 功能 对比"
                maxLength={500}
              />
            </label>
            <div className="console-actions">
              <button className="button button-primary" onClick={() => void executeSearch("search")} disabled={running !== null || saving}>
                {running === "search" ? "检索中" : "立即搜索"}
              </button>
              <button className="button button-secondary" onClick={() => void executeSearch("test")} disabled={running !== null || saving}>
                {running === "test" ? "测试中" : "测试已保存配置"}
              </button>
            </div>
            <p className="console-hint">使用已保存的配置发出请求，超时 30 秒；爬虫模式会启动无头浏览器。</p>
          </section>

          <div className="section-heading-row">
            <div>
              <span className="section-kicker">ACTIVE CHANNEL</span>
              <h2 id="search-editor-title">{SEARCH_PROVIDER_LABELS[draft.provider]}</h2>
            </div>
            <span className={`config-badge ${canReuseKey || isCrawler ? "is-ready" : ""}`}>
              {isCrawler ? "本地模式" : canReuseKey ? "密钥已保存" : "等待密钥"}
            </span>
          </div>

          <form onSubmit={(event) => { event.preventDefault(); void save(); }}>
            {!isCrawler ? (
              <label className="field">
                <span>搜索 API Key</span>
                <div className="secret-input">
                  <input
                    type={showKey ? "text" : "password"}
                    value={draft.apiKey ?? ""}
                    onChange={(event) => update("apiKey", event.target.value)}
                    placeholder={canReuseKey ? "留空则保留当前引擎的密钥" : "输入当前搜索引擎的 API Key"}
                    autoComplete="new-password"
                  />
                  <button type="button" onClick={() => setShowKey((visible) => !visible)}>
                    {showKey ? "隐藏" : "显示"}
                  </button>
                </div>
              </label>
            ) : (
              <div className="crawler-spec">
                <span className="section-kicker">PLAYWRIGHT / FALLBACK</span>
                <h3>无头浏览器兜底</h3>
                <p>此通道不需要 API Key。将依次尝试 Chromium、Edge、Chrome，读取 Bing 前 3 页结果，失败时回退百度。</p>
                <div><span>超时</span><strong>30 秒</strong></div>
                <div><span>正文上限</span><strong>12,000 字符</strong></div>
              </div>
            )}

            <label className="field">
              <span>单次搜索最大结果数</span>
              <div className="number-input-wrap">
                <input
                  type="number"
                  min="1"
                  max="20"
                  step="1"
                  value={draft.maxResults}
                  onChange={(event) => update("maxResults", Number(event.target.value))}
                />
                <span>条 / 1–20</span>
              </div>
            </label>

            <label className="toggle-control search-enable-toggle">
              <input
                type="checkbox"
                checked={draft.enabled}
                onChange={(event) => update("enabled", event.target.checked)}
              />
              <span className="toggle-track" aria-hidden="true" />
              <span><strong>启用此搜索配置</strong><small>保存后作为调研员角色的默认检索入口</small></span>
            </label>

            {error && <div className="inline-message is-error" role="alert">{error}</div>}
            {notice && <div className="inline-message is-success" role="status">{notice}</div>}

            <div className="form-actions">
              <button type="submit" className="button button-primary" disabled={saving || !dirty}>
                {saving ? "正在保存" : dirty ? "保存搜索配置" : "配置已保存"}
              </button>
            </div>
          </form>

          {result && (
            <section className="search-results" aria-labelledby="search-results-title">
              <div className="section-heading-row">
                <div>
                  <span className="section-kicker">{result.mode === "crawler" ? "CRAWLER OUTPUT" : "API OUTPUT"}</span>
                  <h2 id="search-results-title">{result.ok ? `${result.results.length} 条结果` : "搜索未成功"}</h2>
                </div>
                <span>{SEARCH_PROVIDER_LABELS[result.provider]} · {result.latencyMs} ms</span>
              </div>
              {!result.ok && <div className="inline-message is-error" role="alert">{result.error}</div>}
              <ol className="result-list">
                {result.results.map((item) => (
                  <li key={item.url}>
                    <a href={item.url} target="_blank" rel="noreferrer">{item.title}</a>
                    <span className="result-url">{item.url}</span>
                    <p>{item.snippet}</p>
                    <button className="button button-quiet fetch-button" onClick={() => void fetchPage(item.url)} disabled={fetching}>
                      抓取正文
                    </button>
                  </li>
                ))}
              </ol>
            </section>
          )}

          {fetching && <div className="inline-message" role="status">正在用无头浏览器抓取网页正文…</div>}
          {page && (
            <section className="page-preview" aria-labelledby="page-preview-title">
              <div className="section-heading-row">
                <div>
                  <span className="section-kicker">EXTRACTED PAGE</span>
                  <h2 id="page-preview-title">{page.ok ? page.title : "正文抓取失败"}</h2>
                </div>
                <button className="button button-quiet" onClick={() => setPage(null)}>关闭</button>
              </div>
              <code className="page-url">{page.url}</code>
              {!page.ok && <div className="inline-message is-error" role="alert">{page.error}</div>}
              {page.ok && (
                <>
                  <pre className="page-text">{page.text}</pre>
                  <div className="page-meta">{page.text.length} 字符 · {page.latencyMs} ms{page.truncated ? " · 已截断" : ""}</div>
                </>
              )}
            </section>
          )}
        </section>
      </div>
    </div>
  );
}

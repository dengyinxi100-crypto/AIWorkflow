import { useCallback, useEffect, useState } from "react";
import type { InterceptResult, LocalTool, ToolExecutionLog } from "../../shared/types";

const SAMPLE_OUTPUT = `我先查一下竞品，再调用本地工具验证。

\`\`\`json
{"action":"search","query":"图文社区 竞品 功能对比"}
\`\`\`

\`\`\`json
{"action":"execute_local","tool":"python","command":"python -c print(1+1)"}
\`\`\`
`;

const STATUS_LABELS: Record<InterceptResult["status"], string> = {
  executed: "已执行",
  denied: "已拒绝",
  blocked: "已拦截",
  failed: "执行失败",
};

function readableError(error: unknown): string {
  if (error instanceof Error) return error.message.replace(/^Error invoking remote method '[^']+': Error: /, "");
  return "操作失败，请重试";
}

interface InterceptorPanelProps {
  tools: LocalTool[];
}

export function InterceptorPanel({ tools }: InterceptorPanelProps) {
  const [output, setOutput] = useState(SAMPLE_OUTPUT);
  const [results, setResults] = useState<InterceptResult[]>([]);
  const [logs, setLogs] = useState<ToolExecutionLog[]>([]);
  const [available, setAvailable] = useState<LocalTool[]>(tools);
  const [toolId, setToolId] = useState(tools[0]?.id ?? "python");
  const [command, setCommand] = useState("python -c print(1+1)");
  const [running, setRunning] = useState<"parse" | "command" | null>(null);
  const [error, setError] = useState("");

  const loadLogs = useCallback(async () => {
    try {
      setLogs(await window.aiWorkflow.actions.listLogs());
    } catch (caught) {
      setError(readableError(caught));
    }
  }, []);

  // 自行拉取最新工具列表与日志，避免使用应用启动时的旧快照
  const loadTools = useCallback(async () => {
    try {
      const settings = await window.aiWorkflow.settings.getState();
      setAvailable(settings.tools);
      setToolId((current) =>
        settings.tools.some((tool) => tool.id === current) ? current : (settings.tools[0]?.id ?? ""),
      );
    } catch (caught) {
      setError(readableError(caught));
    }
  }, []);

  useEffect(() => {
    void loadLogs();
    void loadTools();
  }, [loadLogs, loadTools]);

  useEffect(() => {
    setAvailable(tools);
  }, [tools]);

  const runParse = async () => {
    setRunning("parse");
    setError("");
    setResults([]);
    try {
      setResults(await window.aiWorkflow.actions.intercept(output, null));
      await loadLogs();
    } catch (caught) {
      setError(readableError(caught));
    } finally {
      setRunning(null);
    }
  };

  const runCommand = async () => {
    setRunning("command");
    setError("");
    setResults([]);
    try {
      setResults([await window.aiWorkflow.actions.executeCommand(toolId, command)]);
      await loadLogs();
    } catch (caught) {
      setError(readableError(caught));
    } finally {
      setRunning(null);
    }
  };

  return (
    <div className="panel-layout">
      <header className="workspace-header reveal-item">
        <div>
          <h1>执行拦截</h1>
        </div>
        <div className="network-state is-active">
          <span className="status-dot" />
          拦截器在线
        </div>
      </header>

      <div className="interceptor-grid reveal-item">
        <section className="interceptor-card" aria-labelledby="parse-title">
          <div className="section-heading-row">
            <div>
              <span className="section-kicker">MODEL OUTPUT</span>
              <h2 id="parse-title">解析模型输出</h2>
            </div>
            <span>动作标签</span>
          </div>
          <label className="field">
            <span>把模型回复粘贴到这里</span>
            <textarea value={output} onChange={(event) => setOutput(event.target.value)} rows={12} />
          </label>
          <div className="form-actions">
            <button className="button button-primary" onClick={() => void runParse()} disabled={running !== null}>
              {running === "parse" ? "拦截中" : "解析并拦截执行"}
            </button>
          </div>
        </section>

        <section className="interceptor-card" aria-labelledby="command-title">
          <div className="section-heading-row">
            <div>
              <span className="section-kicker">LOCAL COMMAND</span>
              <h2 id="command-title">直接调用本地工具</h2>
            </div>
            <span>300 秒超时</span>
          </div>
          <label className="field">
            <span>工具</span>
            <select value={toolId} onChange={(event) => setToolId(event.target.value)}>
              {available.length === 0 && <option value="">尚未扫描到工具</option>}
              {available.map((tool) => (
                <option key={tool.id} value={tool.id}>
                  {tool.name}（{tool.autoApprove ? "自动执行" : "需确认"}）
                </option>
              ))}
            </select>
          </label>
          <label className="field">
            <span>命令</span>
            <input value={command} onChange={(event) => setCommand(event.target.value)} maxLength={4000} />
          </label>
          <div className="form-actions">
            <button className="button button-secondary" onClick={() => void runCommand()} disabled={running !== null || available.length === 0}>
              {running === "command" ? "执行中" : "请求执行"}
            </button>
          </div>
          <p className="console-hint">示例：<code>python -c print(1+1)</code>。危险指令（如 rm -rf、format、del /f）会被直接拒绝。</p>
        </section>
      </div>

      {error && <div className="inline-message is-error" role="alert">{error}</div>}

      {results.length > 0 && (
        <section className="intercept-results reveal-item" aria-labelledby="results-title">
          <div className="section-heading-row">
            <div>
              <span className="section-kicker">INTERCEPT RESULT</span>
              <h2 id="results-title">拦截结果</h2>
            </div>
            <span>{results.length} 个动作</span>
          </div>
          {results.map((result, index) => (
            <article key={`${result.kind}-${index}`} className={`intercept-item is-${result.status}`}>
              <div className="intercept-head">
                <strong>{result.kind}</strong>
                <span className={`intercept-status is-${result.status}`}>{STATUS_LABELS[result.status]}</span>
                <small>{result.durationMs} ms</small>
              </div>
              <p>{result.message}</p>
              {result.output && <pre className="stage-output">{result.output}</pre>}
            </article>
          ))}
        </section>
      )}

      <section className="intercept-results reveal-item" aria-labelledby="logs-title">
        <div className="section-heading-row">
          <div>
            <span className="section-kicker">EXECUTION LOG</span>
            <h2 id="logs-title">执行日志</h2>
          </div>
          <span>{logs.length} 条</span>
        </div>
        {logs.length === 0 ? (
          <div className="inline-message" role="status">还没有执行记录。</div>
        ) : (
          <div className="log-list">
            {logs.map((log) => (
              <div key={log.id} className={`log-item ${log.success ? "is-ok" : "is-fail"}`}>
                <div className="log-head">
                  <strong>{log.toolId ?? "未知工具"}</strong>
                  <span>{log.success ? "成功" : "失败"}</span>
                  <small>{new Date(log.createdAt).toLocaleTimeString()}</small>
                </div>
                <code>{log.command}</code>
                {log.output && <pre className="log-output">{log.output}</pre>}
              </div>
            ))}
          </div>
        )}
      </section>
    </div>
  );
}

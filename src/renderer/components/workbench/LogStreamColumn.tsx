import { useEffect, useMemo, useRef, useState } from "react";
import { ROLE_DEFINITION_MAP } from "../../../shared/roles";
import { SEARCH_PROVIDER_LABELS } from "../../../shared/labels";
import type { SearchConfig, LocalTool, ToolExecutionLog } from "../../../shared/types";
import { STAGE_DEFINITION_MAP, type StageId } from "../../../shared/workflow";
import { formatClock, type LiveStream, type LogEntry, type LogFilter } from "./types";

interface LogStreamColumnProps {
  runId: string | null;
  logs: LogEntry[];
  streams: LiveStream[];
  toolLogs: ToolExecutionLog[];
  searchConfig: SearchConfig | null;
  tools: LocalTool[];
  activeStage: StageId | null;
  running: boolean;
  /** 窄窗口下日志流是覆盖在报告栏上的抽屉，这里控制是否展开 */
  open: boolean;
  onClose(): void;
}

const FILTERS: { id: LogFilter; label: string }[] = [
  { id: "all", label: "全部" },
  { id: "action", label: "动作" },
  { id: "think", label: "思考" },
  { id: "output", label: "输出" },
];

function ToolStatusStrip({
  searchConfig,
  tools,
}: {
  searchConfig: SearchConfig | null;
  tools: LocalTool[];
}) {
  const searchOnline = Boolean(searchConfig?.enabled) && (searchConfig?.provider === "puppeteer" || searchConfig?.hasApiKey);
  const detected = tools.filter((tool) => tool.detected);
  const autoApproved = detected.filter((tool) => tool.autoApprove).length;

  return (
    <div className="wb-status-strip" aria-label="工具与搜索状态">
      <div className="wb-status-cell">
        <span>
          <i className={`wb-dot ${searchOnline ? "is-online" : "is-warn"}`} />
          {searchConfig ? SEARCH_PROVIDER_LABELS[searchConfig.provider] : "联网搜索"}
        </span>
        <em>{searchConfig ? (searchOnline ? "正常" : "未就绪") : "读取中"}</em>
      </div>
      <div className="wb-status-cell">
        <span>
          <i className="wb-dot is-online" />
          无头爬虫
        </span>
        <em>内置待命</em>
      </div>
      <div className="wb-status-cell">
        <span>
          <i className={`wb-dot ${detected.length > 0 ? "is-online" : "is-warn"}`} />
          本地工具
        </span>
        <em>
          {detected.length} 已检测{autoApproved > 0 ? ` · ${autoApproved} 自动` : ""}
        </em>
      </div>
      {detected.slice(0, 3).map((tool) => (
        <div key={tool.id} className="wb-status-cell">
          <span>
            <i className={`wb-dot ${tool.autoApprove ? "is-online" : ""}`} />
            {tool.name}
          </span>
          <em>{tool.autoApprove ? "自动执行" : "需确认"}</em>
        </div>
      ))}
    </div>
  );
}

export function LogStreamColumn({
  runId,
  logs,
  streams,
  toolLogs,
  searchConfig,
  tools,
  activeStage,
  running,
  open,
  onClose,
}: LogStreamColumnProps) {
  const [filter, setFilter] = useState<LogFilter>("all");
  const [follow, setFollow] = useState(true);
  const bodyRef = useRef<HTMLDivElement>(null);

  const runLogs = useMemo(() => logs.filter((entry) => entry.runId === runId), [logs, runId]);
  const runStreams = useMemo(() => streams.filter((stream) => stream.runId === runId), [streams, runId]);
  const runToolLogs = useMemo(() => toolLogs.filter((entry) => entry.runId === runId), [toolLogs, runId]);

  const visibleLogs = useMemo(
    () => (filter === "all" || filter === "action" ? runLogs : []),
    [runLogs, filter],
  );
  const visibleStreams = useMemo(
    () => (filter === "all" || filter === "think" || filter === "output" ? runStreams : []),
    [runStreams, filter],
  );
  const visibleToolLogs = useMemo(
    () => (filter === "all" || filter === "action" ? runToolLogs : []),
    [runToolLogs, filter],
  );

  const tokenChars = useMemo(
    () => runStreams.reduce((sum, stream) => sum + stream.text.length + stream.reasoning.length, 0),
    [runStreams],
  );

  useEffect(() => {
    if (!follow) return;
    const node = bodyRef.current;
    if (node) node.scrollTop = node.scrollHeight;
  }, [visibleLogs.length, visibleStreams, visibleToolLogs.length, follow]);

  const activeStream = runStreams
    .filter((stream) => stream.stage === activeStage)
    .sort((a, b) => b.attempt - a.attempt)[0];

  return (
    <aside
      id="wb-log-col"
      className={`wb-col wb-log-col ${open ? "is-open" : ""}`}
      aria-label="工具状态与日志流"
      data-testid="wb-log-col"
    >
      <header className="wb-col-head">
        <span className="wb-kicker">工具状态 · 日志流</span>
        <span className="wb-log-head-actions">
          <span className="wb-mono">{runLogs.length + runToolLogs.length} 条</span>
          <button
            type="button"
            className="wb-button wb-log-close"
            onClick={onClose}
            aria-label="收起日志流"
            data-testid="wb-log-close"
          >
            收起
          </button>
        </span>
      </header>

      <ToolStatusStrip searchConfig={searchConfig} tools={tools} />

      <div className="wb-log-toolbar">
        {FILTERS.map((item) => (
          <button
            key={item.id}
            className={`wb-filter ${filter === item.id ? "is-active" : ""}`}
            onClick={() => setFilter(item.id)}
          >
            {item.label}
          </button>
        ))}
        <label className="wb-follow">
          <input type="checkbox" checked={follow} onChange={(event) => setFollow(event.target.checked)} />
          <span>跟随</span>
        </label>
      </div>

      <div className="wb-log-stream" ref={bodyRef}>
        {!runId ? (
          <p className="wb-hint">选中一次运行后，这里会实时显示动作日志与模型输出。</p>
        ) : visibleLogs.length === 0 && visibleStreams.length === 0 && visibleToolLogs.length === 0 ? (
          <p className="wb-hint">
            {filter === "all" ? "该运行还没有日志。" : "当前过滤条件下没有内容。"}
          </p>
        ) : (
          <>
            {visibleLogs.map((entry) => (
              <div key={`log-${entry.id}-${entry.at}`} className={`wb-log-entry is-${entry.level}`}>
                <span className="wb-log-time">{formatClock(entry.at)}</span>
                <span className="wb-log-msg">
                  <span className="wb-log-stage">{STAGE_DEFINITION_MAP[entry.stage].name}</span>
                  {entry.role ? ` · ${ROLE_DEFINITION_MAP[entry.role].name}` : ""}
                  {entry.attempt > 1 ? ` · 第 ${entry.attempt} 次` : ""}
                  <br />
                  {entry.message}
                </span>
              </div>
            ))}

            {visibleToolLogs.map((entry) => (
              <div key={`tool-${entry.id}`} className="wb-log-entry is-action">
                <span className="wb-log-time">{formatClock(entry.createdAt)}</span>
                <span className="wb-log-msg">
                  <span className="wb-log-stage">本地执行</span>
                  {entry.toolId ? ` · ${entry.toolId}` : ""}
                  <br />
                  {entry.command}
                </span>
                <div className={`wb-log-block ${entry.success ? "is-ok" : "is-pending"}`}>
                  {entry.output ? entry.output.slice(0, 1200) : "（无输出）"}
                  {entry.output.length > 1200 ? "\n…（输出已截断）" : ""}
                </div>
              </div>
            ))}

            {visibleStreams.map((stream) => (
              <div key={stream.key} className="wb-stream-group">
                <div className="wb-log-entry is-info">
                  <span className="wb-log-time">{formatClock(stream.updatedAt)}</span>
                  <span className="wb-log-msg">
                    <span className="wb-log-stage">{STAGE_DEFINITION_MAP[stream.stage].name}</span>
                    {stream.role ? ` · ${ROLE_DEFINITION_MAP[stream.role].name}` : ""}
                    {` · 第 ${stream.attempt} 次尝试`}
                  </span>
                </div>
                {(filter === "all" || filter === "think") && stream.reasoning && (
                  <div className="wb-reasoning">{stream.reasoning}</div>
                )}
                {(filter === "all" || filter === "output") && stream.text && (
                  <pre className="wb-stream-text">{stream.text}</pre>
                )}
              </div>
            ))}

            {running && activeStream && (activeStream.text || activeStream.reasoning) && (
              <div className="wb-stream-tail">
                <span className="wb-kicker">实时输出 · {STAGE_DEFINITION_MAP[activeStream.stage].name}</span>
                <pre>{activeStream.text || activeStream.reasoning}</pre>
                <span className="wb-caret" aria-hidden="true" />
              </div>
            )}
          </>
        )}
      </div>

      <footer className="wb-log-foot">
        <span>
          {activeStage ? STAGE_DEFINITION_MAP[activeStage].name : "未选择阶段"}
          {activeStream ? ` · 第 ${activeStream.attempt} 次尝试` : ""}
        </span>
        <span>{tokenChars} 字符</span>
      </footer>
    </aside>
  );
}

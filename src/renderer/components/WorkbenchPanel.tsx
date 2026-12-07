import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { AI_LEVEL_DEFINITION_MAP, type AiLevel } from "../../shared/ai-level";
import { type RoleBindingState } from "../../shared/roles";
import { tabById, tabForStage, type ReportTabId } from "../../shared/stage-view";
import type { SettingsState, ToolExecutionLog } from "../../shared/types";
import {
  STAGE_DEFINITION_MAP,
  type StageId,
  type WorkflowRun,
  type WorkflowRunDetail,
} from "../../shared/workflow";
import { LogStreamColumn } from "./workbench/LogStreamColumn";
import { ReportColumn } from "./workbench/ReportColumn";
import { StageTimelineColumn } from "./workbench/StageTimelineColumn";
import { getLiveStreams, subscribeLiveStreams } from "../live-streams";
import type { LogEntry } from "./workbench/types";

interface WorkbenchPanelProps {
  binding: RoleBindingState | null;
  /** 当前 AI 程度；决定这次运行是否调用真实模型 */
  aiLevel: AiLevel | null;
  /** 新建运行统一放在首页 */
  onNewRun(): void;
}

const MAX_LOG_ENTRIES = 400;

let logSequence = 0;

function readableError(error: unknown): string {
  if (error instanceof Error) {
    return error.message.replace(/^Error invoking remote method '[^']+': Error: /, "");
  }
  return "操作失败，请重试";
}

export function WorkbenchPanel({ binding, aiLevel, onNewRun }: WorkbenchPanelProps) {
  const [runs, setRuns] = useState<WorkflowRun[]>([]);
  const [detail, setDetail] = useState<WorkflowRunDetail | null>(null);
  const [selectedStage, setSelectedStage] = useState<StageId | null>(null);
  const [activeTab, setActiveTab] = useState<ReportTabId>("research");
  const [settings, setSettings] = useState<SettingsState | null>(null);
  const [workspacePath, setWorkspacePath] = useState("");
  const [toolLogs, setToolLogs] = useState<ToolExecutionLog[]>([]);
  const [logs, setLogs] = useState<LogEntry[]>([]);
  const [persistedLogs, setPersistedLogs] = useState<LogEntry[]>([]);
  // 实时 token 流由常驻的 App 层收集，这里只读取
  const streams = useSyncExternalStore(subscribeLiveStreams, getLiveStreams);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  // 窄窗口下第三栏改为抽屉；宽窗口由 CSS 忽略这个开关
  const [logOpen, setLogOpen] = useState(false);
  const activeRunId = useRef("");

  // 运行模式由 AI 程度推导，不再单独提供模式开关
  const level: AiLevel = aiLevel ?? "off";
  const levelDefinition = AI_LEVEL_DEFINITION_MAP[level];

  const loadRuns = useCallback(async () => {
    try {
      setRuns(await window.aiWorkflow.workflow.list());
    } catch (caught) {
      setError(readableError(caught));
    }
  }, []);

  const loadSettings = useCallback(async () => {
    try {
      setSettings(await window.aiWorkflow.settings.getState());
    } catch {
      setSettings(null);
    }
  }, []);

  const loadToolLogs = useCallback(async () => {
    try {
      setToolLogs(await window.aiWorkflow.actions.listLogs());
    } catch {
      setToolLogs([]);
    }
  }, []);

  useEffect(() => {
    void loadRuns();
    void loadSettings();
    void loadToolLogs();
    void window.aiWorkflow.workspace
      .get()
      .then((info) => setWorkspacePath(info.path ?? ""))
      .catch(() => setWorkspacePath(""));
  }, [loadRuns, loadSettings, loadToolLogs]);

  // 抽屉打开后按 Esc 收起，避免窄窗口下只能靠按钮退出
  useEffect(() => {
    if (!logOpen) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") setLogOpen(false);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [logOpen]);

  useEffect(() => {
    const unsubscribe = window.aiWorkflow.workflow.onEvent((event) => {
      if (event.type === "stage-log") {
        logSequence += 1;
        const entry: LogEntry = {
          id: logSequence,
          runId: event.runId,
          stage: event.stage,
          attempt: event.attempt,
          role: event.role,
          level: event.level,
          message: event.message,
          at: Date.now(),
        };
        setLogs((current) => [...current.slice(-(MAX_LOG_ENTRIES - 1)), entry]);
        return;
      }

      if (event.type === "stage-updated") {
        setDetail((current) => {
          if (!current || current.run.id !== event.runId) return current;
          return {
            ...current,
            stages: current.stages.map((stage) => (stage.id === event.stage.id ? event.stage : stage)),
          };
        });
        // 动作执行完成后刷新本地执行日志
        if (event.stage.status === "succeeded" || event.stage.status === "failed") {
          void loadToolLogs();
        }
        return;
      }

      if (event.type === "run-updated" || event.type === "run-finished") {
        const run = event.run;
        setDetail((current) => (current && current.run.id === event.runId ? { ...current, run } : current));
        setRuns((current) => {
          const exists = current.some((item) => item.id === event.runId);
          if (!exists) return [run, ...current];
          return current.map((item) => (item.id === event.runId ? run : item));
        });
        if (event.type === "run-finished") {
          void loadRuns();
          void loadToolLogs();
        }
      }
    });
    return unsubscribe;
  }, [loadRuns, loadToolLogs]);

  const openRun = useCallback(async (runId: string) => {
    setError("");
    try {
      const [next, history] = await Promise.all([
        window.aiWorkflow.workflow.get(runId),
        window.aiWorkflow.workflow.listLogs(runId).catch(() => []),
      ]);
      activeRunId.current = runId;
      setDetail(next);
      setSelectedStage(next.run.currentStage);
      const tab = tabForStage(next.run.currentStage);
      if (tab) setActiveTab(tab);
      setPersistedLogs(
        history.map((record) => ({
          id: record.id,
          runId: record.runId,
          stage: record.stage,
          attempt: record.attempt,
          role: record.role,
          level: record.level,
          message: record.message,
          at: record.createdAt,
        })),
      );
    } catch (caught) {
      setError(readableError(caught));
    }
  }, []);

  // 从首页新建运行后切到工作台时，自动打开最近一次运行
  useEffect(() => {
    if (!detail && runs.length > 0) void openRun(runs[0]!.id);
  }, [detail, openRun, runs]);

  const cancel = async () => {
    if (!detail) return;
    setBusy(true);
    try {
      setDetail(await window.aiWorkflow.workflow.cancel(detail.run.id));
    } catch (caught) {
      setError(readableError(caught));
    } finally {
      setBusy(false);
    }
  };

  const resume = async () => {
    if (!detail) return;
    setBusy(true);
    setError("");
    try {
      setDetail(await window.aiWorkflow.workflow.resume(detail.run.id));
    } catch (caught) {
      setError(readableError(caught));
    } finally {
      setBusy(false);
    }
  };

  const selectStage = (stage: StageId) => {
    setSelectedStage(stage);
    const tab = tabForStage(stage);
    if (tab) setActiveTab(tab);
  };

  /** 切 Tab 时把选中阶段同步到该 Tab 的首个阶段，避免停留在 INIT / DONE 时挡住 Tab 内容 */
  const selectTab = (tab: ReportTabId) => {
    setActiveTab(tab);
    const first = tabById(tab).stages[0];
    if (first) setSelectedStage(first);
  };

  const blocked = binding !== null && !binding.runnable;
  const blockingMessages = binding?.issues.filter((issue) => issue.level === "blocking").map((issue) => issue.message) ?? [];
  const runId = detail?.run.id ?? null;

  const progress = useMemo(() => {
    if (!detail) return 0;
    const done = detail.stages.filter((stage) => stage.status === "succeeded").length;
    return detail.stages.length > 0 ? Math.round((done / detail.stages.length) * 100) : 0;
  }, [detail]);

  /** 持久化日志补齐实时日志：同一条动作既在内存也在库里，按「阶段+尝试+消息」去重，实时优先 */
  const mergedLogs = useMemo(() => {
    if (!runId) return [];
    const live = logs.filter((entry) => entry.runId === runId);
    const counts = new Map<string, number>();
    for (const entry of live) {
      const key = `${entry.stage}|${entry.attempt}|${entry.message}`;
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
    const restored: LogEntry[] = [];
    for (const entry of persistedLogs) {
      const key = `${entry.stage}|${entry.attempt}|${entry.message}`;
      const remaining = counts.get(key) ?? 0;
      if (remaining > 0) {
        counts.set(key, remaining - 1);
        continue;
      }
      restored.push(entry);
    }
    return [...restored, ...live].sort((a, b) => a.at - b.at);
  }, [logs, persistedLogs, runId]);

  return (
    <div className="wb-shell">
      <header className="wb-topbar">
        <div className="wb-topbar-project">
          <strong>{detail ? detail.run.projectName : "工作台"}</strong>
          {detail && <span>{detail.run.requirement}</span>}
        </div>
        <div className="wb-topbar-state">
          {detail && (
            <>
              <span className={`wb-badge is-${detail.run.status}`}>
                {detail.run.status === "running"
                  ? `运行中 · ${STAGE_DEFINITION_MAP[detail.run.currentStage].name}`
                  : detail.run.status === "completed"
                    ? "已完成"
                    : detail.run.status === "awaiting_review"
                      ? "等待文件确认"
                      : detail.run.status === "awaiting_input"
                        ? "等待回答"
                        : detail.run.status === "paused"
                          ? "已暂停"
                          : detail.run.status === "failed"
                            ? "失败"
                            : "已取消"}
              </span>
              <div className="wb-progress" role="progressbar" aria-valuenow={progress} aria-valuemin={0} aria-valuemax={100}>
                <i style={{ width: `${progress}%` }} />
              </div>
              <span className="wb-mono">
                {detail.stages.filter((stage) => stage.status === "succeeded").length} / {detail.stages.length}
              </span>
              <span className="wb-chip" title={levelDefinition.summary}>
                AI 程度 {levelDefinition.label}
              </span>
              <span className="wb-chip wb-chip-mode">{detail.run.mode === "real" ? "本次运行：真实模型" : "本次运行：内置数据"}</span>
              <span className="wb-chip wb-chip-context">共享上下文 · {detail.stages.filter((stage) => stage.status === "succeeded").length} 阶段</span>
            </>
          )}
          <button
            type="button"
            className="wb-button wb-log-toggle"
            aria-expanded={logOpen}
            aria-controls="wb-log-col"
            onClick={() => setLogOpen((value) => !value)}
            data-testid="wb-log-toggle"
          >
            日志流
          </button>
        </div>
      </header>

      {error && (
        <div className="wb-alert is-error" role="alert">
          <span>{error}</span>
          <button className="wb-button" onClick={() => setError("")}>关闭</button>
        </div>
      )}
      {blocked && (
        <div className="wb-alert is-error" role="alert">
          <span>运行已被拦截：{blockingMessages.join("；")}。请先到「角色绑定」完成配置，再到首页新建运行。</span>
        </div>
      )}

      <div className="wb-columns">
        <StageTimelineColumn
          runs={runs}
          detail={detail}
          selectedStage={selectedStage}
          onSelectStage={selectStage}
          onOpenRun={(id) => void openRun(id)}
          onCancel={() => void cancel()}
          onResume={() => void resume()}
          onNewRun={onNewRun}
          busy={busy}
        />
        <ReportColumn
          detail={detail}
          selectedStage={selectedStage}
          activeTab={activeTab}
          onTabChange={selectTab}
          workspacePath={workspacePath}
        />
        <LogStreamColumn
          runId={runId}
          logs={mergedLogs}
          streams={streams}
          toolLogs={toolLogs}
          searchConfig={settings?.searchConfig ?? null}
          tools={settings?.tools ?? []}
          activeStage={selectedStage}
          running={detail?.run.status === "running"}
          open={logOpen}
          onClose={() => setLogOpen(false)}
        />
      </div>
    </div>
  );
}


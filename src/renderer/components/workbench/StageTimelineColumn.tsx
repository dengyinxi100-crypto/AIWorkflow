import { ROLE_DEFINITION_MAP } from "../../../shared/roles";
import { toCodeView } from "../../../shared/stage-view";
import {
  STAGE_DEFINITION_MAP,
  STAGE_GROUPS,
  type StageId,
  type StageRecord,
  type WorkflowRun,
} from "../../../shared/workflow";
import { formatDuration } from "./types";

const STAGE_STATUS_LABELS: Record<StageRecord["status"], string> = {
  pending: "待执行",
  running: "执行中",
  succeeded: "完成",
  failed: "失败",
  escalated: "已升级",
  skipped: "已跳过",
};

const RUN_STATUS_LABELS: Record<WorkflowRun["status"], string> = {
  running: "运行中",
  awaiting_review: "等待确认",
  awaiting_input: "等待回答",
  paused: "已暂停",
  completed: "已完成",
  failed: "失败",
  cancelled: "已取消",
};

interface StageTimelineColumnProps {
  runs: WorkflowRun[];
  detail: { run: WorkflowRun; stages: StageRecord[] } | null;
  selectedStage: StageId | null;
  onSelectStage(stage: StageId): void;
  onOpenRun(runId: string): void;
  onCancel(): void;
  onResume(): void;
  onNewRun(): void;
  busy: boolean;
}

export function StageTimelineColumn({
  runs,
  detail,
  selectedStage,
  onSelectStage,
  onOpenRun,
  onCancel,
  onResume,
  onNewRun,
  busy,
}: StageTimelineColumnProps) {
  const byStage = new Map(detail?.stages.map((stage) => [stage.stage, stage]) ?? []);
  const done = detail?.stages.filter((stage) => stage.status === "succeeded").length ?? 0;
  const total = detail?.stages.length ?? 0;

  return (
    <section className="wb-col wb-timeline-col" aria-label="运行与阶段">
      <header className="wb-col-head">
        <span className="wb-kicker">阶段时间轴</span>
        <span className="wb-mono">{detail ? `${done} / ${total}` : "—"}</span>
      </header>

      <div className="wb-col-body">
        {detail ? (
          <div className="wb-run-card">
            <div className="wb-run-head">
              <strong>{detail.run.projectName}</strong>
              <span className={`wb-badge is-${detail.run.status}`}>{RUN_STATUS_LABELS[detail.run.status]}</span>
            </div>
            <p className="wb-run-requirement">{detail.run.requirement}</p>
            <div className="wb-run-meta">
              <span>{detail.run.mode === "real" ? "真实模型" : "内置数据"}</span>
              <span>{new Date(detail.run.createdAt).toLocaleString()}</span>
            </div>
            {detail.run.error && <p className="wb-run-error">{detail.run.error}</p>}
            {detail.run.status === "awaiting_review" && detail.run.review && (
              <p className="wb-hint">
                {detail.run.review.kind === "step"
                  ? `等待步骤确认${
                      detail.run.review.files.length > 0 ? `（含 ${detail.run.review.files.length} 个待写入文件）` : ""
                    }；请到首页确认或退回修改后才会继续。`
                  : `等待确认 ${detail.run.review.files.length} 个文件；请到首页确认、修改或取消后才会继续。`}
              </p>
            )}
            <div className="wb-run-actions">
              {detail.run.status === "running" && (
                <button className="wb-button is-primary" onClick={onCancel} disabled={busy}>取消运行</button>
              )}
              {detail.run.status !== "running" &&
                detail.run.status !== "completed" &&
                detail.run.status !== "awaiting_review" && (
                  <button className="wb-button is-primary" onClick={onResume} disabled={busy}>断点续跑</button>
                )}
              <button className="wb-button" onClick={onNewRun} disabled={busy}>新建运行</button>
            </div>
          </div>
        ) : (
          <div className="wb-run-card is-empty">
            <p>还没有选中运行。新建一次运行，或从下方记录里打开历史运行。</p>
            <div className="wb-run-actions">
              <button className="wb-button is-primary" onClick={onNewRun} disabled={busy}>新建运行</button>
            </div>
          </div>
        )}

        <ol className="wb-stage-list">
          {STAGE_GROUPS.map((group) => {
            const isParallel = group.length > 1;
            return (
              <li key={group.join("+")} className={isParallel ? "wb-parallel" : undefined}>
                {isParallel && (
                  <div className="wb-parallel-label">
                    并行组 · {group.map((stage) => STAGE_DEFINITION_MAP[stage].name).join(" / ")}
                  </div>
                )}
                <div className="wb-parallel-body">
                  {group.map((stageId) => {
                    const record = byStage.get(stageId);
                    const definition = STAGE_DEFINITION_MAP[stageId];
                    const status = record?.status ?? "pending";
                    const roleName = record?.role
                      ? ROLE_DEFINITION_MAP[record.role].name
                      : definition.role
                        ? ROLE_DEFINITION_MAP[definition.role].name
                        : "引擎";
                    const fileCount = record ? toCodeView(record.output).files.length : 0;
                    return (
                      <button
                        key={stageId}
                        className={`wb-stage is-${status} ${selectedStage === stageId ? "is-selected" : ""}`}
                        onClick={() => onSelectStage(stageId)}
                        aria-current={selectedStage === stageId ? "true" : undefined}
                      >
                        <span className="wb-stage-dot" aria-hidden="true" />
                        <span className="wb-stage-main">
                          <strong>{definition.name}</strong>
                          <small>
                            {roleName}
                            {record?.escalated ? " · 已升级 manager" : ""}
                            {record && record.durationMs > 0 ? ` · ${formatDuration(record.durationMs)}` : ""}
                            {fileCount > 0 ? ` · ${fileCount} 个产出文件` : ""}
                          </small>
                        </span>
                        <span className="wb-stage-status">{STAGE_STATUS_LABELS[status]}</span>
                      </button>
                    );
                  })}
                </div>
              </li>
            );
          })}
        </ol>

        <div className="wb-history">
          <div className="wb-sub-head">
            <span className="wb-kicker">运行记录</span>
            <span className="wb-mono">{runs.length} 条</span>
          </div>
          {runs.length === 0 ? (
            <p className="wb-hint">暂无运行记录</p>
          ) : (
            <div className="wb-run-list">
              {runs.map((run) => (
                <button
                  key={run.id}
                  className={`wb-run-item ${detail?.run.id === run.id ? "is-selected" : ""}`}
                  onClick={() => onOpenRun(run.id)}
                >
                  <strong>{run.projectName}</strong>
                  <span>
                    {RUN_STATUS_LABELS[run.status]} · {STAGE_DEFINITION_MAP[run.currentStage].name}
                  </span>
                  <small>{new Date(run.createdAt).toLocaleString()}</small>
                </button>
              ))}
            </div>
          )}
        </div>
      </div>
    </section>
  );
}

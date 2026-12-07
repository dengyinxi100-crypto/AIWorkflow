import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AskUserQuestion } from "../shared/actions";
import { modeForAiLevel } from "../shared/ai-level";
import { validateWorkflowAttachments } from "../shared/attachment-validation";
import {
  describePlan,
  describeRolePlan,
  normalizePlan,
  parseTriageDraft,
  toRunQuestions,
  type NormalizedPlan,
} from "../shared/plan";
import {
  buildReviseSystemPrompt,
  buildReviseUserPrompt,
  currentRevision,
  fallbackRevision,
  parseReviseDecision,
  restartRevision,
  stageIndex,
  type ReviseDecision,
  type ReviseMode,
} from "../shared/revise";
import { summarizeStageOutput } from "../shared/prompts";
import type { RoleId } from "../shared/roles";
import type { QuotaState } from "../shared/types";
import {
  STAGE_DEFINITION_MAP,
  STAGE_GROUPS,
  type ReviewFile,
  type RunMessage,
  type RunQuestion,
  type RunReview,
  type StageId,
  type StageLogRecord,
  type StageRecord,
  type WorkflowEvent,
  type WorkflowRun,
  type WorkflowRunDetail,
  type WorkflowStartInput,
} from "../shared/workflow";
import type { AppDatabase } from "./database";
import { streamChat } from "./llm-client";
import type { StageContext, StageExecutor } from "./stage-executor";
import { prepareRunAttachments } from "./run-attachments";
import { writeWorkspaceFiles } from "./workspace-files";

/** 文档第三章：连续 2 次失败后升级到 manager */
const MAX_ATTEMPTS = 2;
/** 补充说明打断在途调用后，等待执行循环退出的最长时间 */
const PAUSE_WAIT_MS = 8000;

function reviewFilesFromOutput(output: unknown): ReviewFile[] {
  if (!output || typeof output !== "object" || Array.isArray(output)) return [];
  const files = (output as Record<string, unknown>).files;
  if (!Array.isArray(files)) return [];
  const result: ReviewFile[] = [];
  for (const item of files) {
    if (!item || typeof item !== "object") continue;
    const record = item as Record<string, unknown>;
    if (typeof record.path !== "string" || typeof record.content !== "string") continue;
    const path = record.path.trim();
    if (!path) continue;
    result.push({ path, content: record.content });
  }
  return result;
}

export type WorkflowEventListener = (event: WorkflowEvent) => void;
export type StageExecutorFactory = (
  mode: WorkflowRun["mode"],
  failStages: { stage: StageId; times: number }[],
) => StageExecutor;

export interface WorkflowEngineOptions {
  /** 附件根目录；生产环境用 userData，测试默认落到系统临时目录 */
  attachmentsDir?: string;
  /** 变更路由等引擎内模型调用后，通知界面刷新额度 */
  onUsage?: (state: QuotaState) => void;
  /** 测试注入的 fetch；不传则用全局 fetch */
  fetchImpl?: typeof fetch;
}

type HaltReason = "pause" | "cancel";

interface StageRunOutcome {
  ok: boolean;
  error?: string;
  paused?: boolean;
  needsInput?: boolean;
  asked?: { stage: StageId; questions: AskUserQuestion[] };
}

export class WorkflowEngine {
  private readonly listeners = new Set<WorkflowEventListener>();
  /** 打断原因：pause 保留进度可继续，cancel 结束运行 */
  private readonly halt = new Map<string, HaltReason>();
  private readonly running = new Set<string>();
  private readonly controllers = new Map<string, AbortController>();
  private readonly attachmentsDir: string;
  private readonly onUsage?: (state: QuotaState) => void;
  private readonly fetchImpl?: typeof fetch;

  constructor(
    private readonly database: AppDatabase,
    private readonly createExecutor: StageExecutorFactory,
    options: WorkflowEngineOptions = {},
  ) {
    this.attachmentsDir = options.attachmentsDir ?? join(tmpdir(), "aiworkflow-attachments");
    this.onUsage = options.onUsage;
    this.fetchImpl = options.fetchImpl;
  }

  onEvent(listener: WorkflowEventListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private emit(event: WorkflowEvent): void {
    // 动作日志写入 SQLite，界面切走或重启后仍可回溯；token 流体积大，只走实时通道
    if (event.type === "stage-log") {
      try {
        this.database.logStageEvent({
          runId: event.runId,
          stage: event.stage,
          attempt: event.attempt,
          role: event.role ?? "",
          level: event.level,
          message: event.message,
        });
      } catch {
        // 日志落库失败不能影响引擎推进
      }
    }
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch {
        // 监听器异常不能影响引擎推进
      }
    }
  }

  private log(input: {
    runId: string;
    stage: StageId;
    role?: RoleId | null;
    level?: "info" | "action" | "warn";
    message: string;
  }): void {
    this.emit({
      type: "stage-log",
      runId: input.runId,
      stage: input.stage,
      role: input.role ?? null,
      attempt: 0,
      level: input.level ?? "info",
      message: input.message,
    });
  }

  private emitMessage(message: RunMessage): void {
    this.emit({ type: "run-message", runId: message.runId, message });
  }

  private addMessage(input: {
    runId: string;
    role: RunMessage["role"];
    kind: RunMessage["kind"];
    content: string;
    stage: StageId | null;
  }): RunMessage {
    const message = this.database.addRunMessage(input);
    this.emitMessage(message);
    return message;
  }

  listStageLogs(runId: unknown): StageLogRecord[] {
    if (typeof runId !== "string" || !runId) throw new Error("运行 ID 无效");
    return this.database.listStageLogs(runId);
  }

  /** 启动前必须通过角色绑定检查，manager 未绑定时直接拦截 */
  async start(input: WorkflowStartInput): Promise<WorkflowRunDetail> {
    await this.assertRunnable("启动");
    // 运行模式只由当前 AI 程度推导：OFF 用内置数据，LOW 及以上调用真实模型
    const mode = modeForAiLevel(this.database.getAiLevel());
    const attachments = validateWorkflowAttachments(input.attachments);
    const runId = randomUUID();
    const preparedAttachments = prepareRunAttachments(attachments, {
      runId,
      directory: this.attachmentsDir,
    });
    const detail = this.database.createRun(input.projectName, input.requirement, mode, {
      id: runId,
      attachments: preparedAttachments,
    });
    this.halt.delete(detail.run.id);
    this.emit({ type: "run-updated", runId: detail.run.id, run: detail.run });
    if (preparedAttachments.length > 0) {
      this.emit({
        type: "stage-log",
        runId: detail.run.id,
        stage: "INIT",
        role: null,
        attempt: 0,
        level: "action",
        message: `已接收 ${preparedAttachments.length} 个附件：${preparedAttachments
          .map((attachment) => `[${attachment.kind === "url" ? "网页" : attachment.kind === "image" ? "图片" : "文件"}] ${attachment.name}`)
          .join("、")}`,
      });
    }
    void this.execute(detail.run.id, mode, input.failStages ?? []);
    return detail;
  }

  /**
   * 暂停：中断在途模型调用，保留已完成阶段。
   * 之后通过 sendMessage 补充说明即可从断点继续，而不是重新开一条运行。
   */
  pause(runId: unknown): WorkflowRunDetail {
    const detail = this.getRun(runId);
    if (detail.run.status === "awaiting_review") {
      throw new Error("该运行正在等待步骤确认，请先确认或退回修改");
    }
    if (detail.run.status !== "running") return detail;

    this.halt.set(detail.run.id, "pause");
    this.controllers.get(detail.run.id)?.abort();
    this.database.updateRun(detail.run.id, { status: "paused", error: null });
    const paused = this.requireRun(detail.run.id);
    this.emit({ type: "run-updated", runId: detail.run.id, run: paused.run });
    this.log({
      runId: detail.run.id,
      stage: paused.run.currentStage,
      level: "warn",
      message: "已暂停：在途调用被中断，已完成的阶段保留；补充说明后会从这里继续",
    });
    return paused;
  }

  /**
   * 继续运行。可以附带一条补充说明：
   * - 运行中调用 = 先暂停，再把说明记入上下文并继续；
   * - 已暂停 / 失败 / 取消 = 记入说明后从第一个未完成的阶段继续；
   * - 等待回答 = 这条内容作为对 AI 提问的回答。
   */
  async sendMessage(runId: unknown, text: unknown): Promise<WorkflowRunDetail> {
    const detail = this.getRun(runId);
    if (typeof text !== "string" || !text.trim()) throw new Error("补充内容不能为空");
    const content = text.trim().slice(0, 4000);

    if (detail.run.status === "awaiting_review") {
      throw new Error("该运行正在等待步骤确认，请先确认或退回修改");
    }
    if (detail.run.status === "completed") {
      throw new Error("该运行已完成，请开始新的运行");
    }

    const answering = detail.run.status === "awaiting_input" || detail.run.questions.length > 0;
    if (detail.run.status === "running") {
      // 打断在途调用；真正的退出由下面的等待统一处理
      this.halt.set(detail.run.id, "pause");
      this.controllers.get(detail.run.id)?.abort();
    }
    // 暂停/取消刚发生时执行循环可能还在收尾，必须等它退出再启动新一轮，避免两个循环同时写阶段
    if (this.running.has(detail.run.id)) {
      await this.waitForIdle(detail.run.id, PAUSE_WAIT_MS);
      if (this.running.has(detail.run.id)) {
        throw new Error("运行仍在停止中，请稍后再发送");
      }
    }

    this.addMessage({
      runId: detail.run.id,
      role: "user",
      kind: answering ? "answer" : "guidance",
      content,
      stage: detail.run.currentStage,
    });

    // 回答后旧的提问作废，阶段会带着答案重新执行
    this.halt.delete(detail.run.id);
    this.database.updateRun(detail.run.id, {
      status: "running",
      error: null,
      questions: null,
      mode: modeForAiLevel(this.database.getAiLevel()),
    });
    const refreshed = this.requireRun(detail.run.id);
    this.emit({ type: "run-updated", runId: detail.run.id, run: refreshed.run });
    this.log({
      runId: detail.run.id,
      stage: refreshed.run.currentStage,
      level: "action",
      message: answering ? "已收到回答，继续执行被中断的阶段" : "已收到补充说明，带着新信息继续执行",
    });
    void this.execute(detail.run.id, refreshed.run.mode, []);
    return refreshed;
  }

  cancel(runId: unknown): WorkflowRunDetail {
    const detail = this.getRun(runId);
    if (detail.run.status === "awaiting_review") {
      this.database.updateRun(detail.run.id, { status: "cancelled", review: null, error: "已取消步骤确认" });
      const cancelled = this.requireRun(detail.run.id);
      this.emit({ type: "run-updated", runId: detail.run.id, run: cancelled.run });
      this.emit({ type: "run-finished", runId: detail.run.id, run: cancelled.run });
      return cancelled;
    }
    if (detail.run.status === "awaiting_input" || detail.run.status === "paused") {
      this.database.updateRun(detail.run.id, {
        status: "cancelled",
        questions: null,
        review: null,
        error: "用户取消运行",
      });
      const cancelled = this.requireRun(detail.run.id);
      this.emit({ type: "run-updated", runId: detail.run.id, run: cancelled.run });
      this.emit({ type: "run-finished", runId: detail.run.id, run: cancelled.run });
      return cancelled;
    }
    if (detail.run.status !== "running") return detail;
    this.halt.set(detail.run.id, "cancel");
    this.controllers.get(detail.run.id)?.abort();
    return detail;
  }

  /** 断点续跑：从第一个未成功、且未被任务划分跳过的阶段继续 */
  async resume(runId: unknown): Promise<WorkflowRunDetail> {
    const detail = this.getRun(runId);
    if (detail.run.status === "awaiting_review") {
      throw new Error("该运行正在等待步骤确认，请先确认或退回修改");
    }
    if (detail.run.status === "awaiting_input" || detail.run.questions.length > 0) {
      throw new Error("AI 正在等待你的回答，请先回答提问再继续");
    }
    if (detail.run.status === "running") throw new Error("该运行仍在进行中");
    if (detail.run.status === "completed") throw new Error("该运行已完成，无需续跑");
    await this.assertRunnable("续跑");

    // 刚暂停时执行循环可能还在收尾：先等它退出，否则新的 execute 会被 running 守卫挡掉
    if (this.running.has(detail.run.id)) {
      await this.waitForIdle(detail.run.id, PAUSE_WAIT_MS);
      if (this.running.has(detail.run.id)) throw new Error("运行仍在停止中，请稍后再继续");
    }

    this.database.updateRun(detail.run.id, {
      status: "running",
      error: null,
      questions: null,
      mode: modeForAiLevel(this.database.getAiLevel()),
    });
    this.halt.delete(detail.run.id);
    const refreshed = this.requireRun(detail.run.id);
    this.emit({ type: "run-updated", runId: detail.run.id, run: refreshed.run });
    void this.execute(detail.run.id, refreshed.run.mode, []);
    return refreshed;
  }

  /** 等待运行结束，供测试与冒烟检查使用 */
  async waitForCompletion(runId: string, timeoutMs = 30_000): Promise<WorkflowRunDetail> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const detail = this.requireRun(runId);
      if (detail.run.status !== "running") return detail;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    throw new Error("等待运行结束超时");
  }

  /** 用户确认（或修改后）把阶段文件写入工作区，然后继续后续阶段 */
  async confirmReview(runId: unknown, rawFiles: unknown): Promise<WorkflowRunDetail> {
    const detail = this.getRun(runId);
    if (detail.run.status !== "awaiting_review" || !detail.run.review) {
      throw new Error("该运行当前没有待确认的步骤");
    }

    const files: ReviewFile[] = Array.isArray(rawFiles)
      ? rawFiles
          .filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === "object")
          .map((item) => ({
            path: typeof item.path === "string" ? item.path : "",
            content: typeof item.content === "string" ? item.content : "",
          }))
          .filter((item) => item.path.trim().length > 0)
      : [];
    // 纯步骤确认（没有文件）时允许空列表；文件确认必须至少有一个文件
    if (files.length === 0 && detail.run.review.kind === "files") {
      throw new Error("没有可写入的文件");
    }

    let written: string[] = [];
    if (files.length > 0) {
      const workspace = this.database.getWorkspacePath();
      if (!workspace) throw new Error("尚未选择工作区，无法写入文件");
      written = writeWorkspaceFiles(workspace, files);
      // 记录已落盘文件：后续角色要在此基础上增量修改
      this.database.appendWrittenFiles(detail.run.id, written);
    }
    this.database.updateRun(detail.run.id, {
      status: "running",
      review: null,
      error: null,
    });
    const reviewed = detail.run.review;
    this.emit({
      type: "stage-log",
      runId: detail.run.id,
      stage: reviewed.stages[0] ?? detail.run.currentStage,
      role: null,
      attempt: 0,
      level: "action",
      message:
        written.length > 0
          ? `已确认并写入 ${written.length} 个文件到工作区：${written.slice(0, 8).join("、")}${written.length > 8 ? "…" : ""}`
          : "已确认本阶段产出，继续下一阶段",
    });
    this.emit({ type: "run-updated", runId: detail.run.id, run: this.requireRun(detail.run.id).run });
    void this.execute(detail.run.id, detail.run.mode, []);
    return this.requireRun(detail.run.id);
  }

  /** 取消当前待确认的文件变更，并终止整个运行 */
  cancelReview(runId: unknown): WorkflowRunDetail {
    const detail = this.getRun(runId);
    if (detail.run.status !== "awaiting_review") return detail;
    this.database.updateRun(detail.run.id, {
      status: "cancelled",
      review: null,
      error: "用户取消了步骤确认",
    });
    const cancelled = this.requireRun(detail.run.id);
    this.emit({ type: "run-updated", runId: detail.run.id, run: cancelled.run });
    this.emit({ type: "run-finished", runId: detail.run.id, run: cancelled.run });
    return cancelled;
  }

  /**
   * 退回修改：不写入文件、不进入下一阶段。
   * 具体从哪一步开始改由管理模型判断（auto）；用户也可以强制只重做本步或全部打回。
   */
  async rejectReview(
    runId: unknown,
    feedback: unknown,
    mode: ReviseMode = "auto",
  ): Promise<WorkflowRunDetail> {
    const detail = this.getRun(runId);
    if (detail.run.status !== "awaiting_review" || !detail.run.review) {
      throw new Error("该运行当前没有待确认的步骤");
    }
    if (typeof feedback !== "string" || !feedback.trim()) {
      throw new Error("请写下需要修改的地方，再退回");
    }
    const text = feedback.trim().slice(0, 4000);
    const reviewed = detail.run.review.stages;
    if (reviewed.length === 0) throw new Error("没有可退回的阶段");

    let decision: ReviseDecision;
    if (mode === "current") {
      decision = currentRevision(reviewed);
    } else if (mode === "restart") {
      decision = restartRevision();
    } else {
      decision = await this.decideRevision(detail, reviewed, text);
    }

    // 用户原话与管理模型的判断都留档，便于回溯为什么从这一步开始改
    this.addMessage({
      runId: detail.run.id,
      role: "user",
      kind: "guidance",
      content: text,
      stage: reviewed[0] ?? null,
    });
    if (decision.source === "manager" && (decision.reason || decision.instructions)) {
      this.addMessage({
        runId: detail.run.id,
        role: "ai",
        kind: "decision",
        content: [
          `从「${STAGE_DEFINITION_MAP[decision.startFrom]?.name ?? decision.startFrom}」开始重做`,
          decision.reason ? `原因：${decision.reason}` : "",
          decision.instructions ? `修改要求：${decision.instructions}` : "",
        ]
          .filter(Boolean)
          .join("\n"),
        stage: decision.startFrom,
      });
    }

    // 起点回到任务划分时，旧计划与跳过结果作废；否则计划仍然有效
    const resetPlan = decision.targets.includes("TRIAGE") || stageIndex(decision.startFrom) <= stageIndex("TRIAGE");
    if (resetPlan) this.database.updateRun(detail.run.id, { plan: null });

    const startIdx = stageIndex(decision.startFrom);
    const resetSet = new Set<StageId>(decision.targets);
    if (decision.mode === "rework") {
      for (const stage of detail.stages) {
        if (stageIndex(stage.stage) >= startIdx) resetSet.add(stage.stage);
      }
    }
    resetSet.add(decision.startFrom);

    for (const stage of detail.stages) {
      if (!resetSet.has(stage.stage)) continue;
      // 计划仍然有效时，被任务划分跳过的阶段继续跳过
      if (stage.status === "skipped" && !resetPlan) continue;
      if (stage.status === "pending") continue;
      // 不传 output：保留上一版产出，重做时作为「上一版」交给模型
      this.patchStage(stage, {
        status: "pending",
        ok: false,
        escalated: false,
        attempts: 0,
        error: null,
        startedAt: null,
        finishedAt: null,
        durationMs: 0,
      });
    }

    this.halt.delete(detail.run.id);
    this.database.updateRun(detail.run.id, {
      status: "running",
      currentStage: decision.startFrom,
      review: null,
      questions: null,
      error: null,
      mode: modeForAiLevel(this.database.getAiLevel()),
    });
    const refreshed = this.requireRun(detail.run.id);
    this.emit({ type: "run-updated", runId: detail.run.id, run: refreshed.run });
    this.log({
      runId: detail.run.id,
      stage: decision.startFrom,
      level: "action",
      message: `已退回修改：${decision.source === "manager" ? "管理模型判断" : "手动选择"}从「${
        STAGE_DEFINITION_MAP[decision.startFrom]?.name ?? decision.startFrom
      }」开始${decision.mode === "rework" ? "，依赖它的后续阶段一起重做" : "重做"}${
        decision.reason ? `；原因：${decision.reason}` : ""
      }`,
    });
    void this.execute(detail.run.id, refreshed.run.mode, []);
    return refreshed;
  }

  /**
   * 让管理模型判断退回修改应该从哪个阶段开始。
   * 管理模型未绑定、端点停用、调用失败或输出不可解析时，退回「只重做被退回阶段」。
   */
  private async decideRevision(
    detail: WorkflowRunDetail,
    reviewed: StageId[],
    feedback: string,
  ): Promise<ReviseDecision> {
    const fallback = fallbackRevision(reviewed, "管理模型不可用，先重做被退回的阶段");
    const binding = this.database.listRoleBindings().find((item) => item.role === "manager");
    if (!binding?.endpointId) return fallback;

    let endpoint: Awaited<ReturnType<AppDatabase["resolveEndpointForLlm"]>>;
    try {
      endpoint = await this.database.resolveEndpointForLlm(binding.endpointId);
    } catch {
      return fallback;
    }
    if (!endpoint.enabled) return fallback;

    const result = await streamChat(
      {
        endpoint: { provider: endpoint.provider, baseUrl: endpoint.baseUrl, model: endpoint.model },
        apiKey: endpoint.apiKey,
        messages: [
          { role: "system", content: buildReviseSystemPrompt() },
          {
            role: "user",
            content: buildReviseUserPrompt({
              requirement: detail.run.requirement,
              plan: detail.run.plan,
              stages: detail.stages.map((stage) => ({
                id: stage.stage,
                role: stage.role,
                status: stage.status,
                summary: summarizeStageOutput(stage.output),
              })),
              reviewed,
              feedback,
            }),
          },
        ],
        maxTokens: 1200,
        temperature: 0,
      },
      this.fetchImpl ? { fetchImpl: this.fetchImpl } : {},
    );

    try {
      this.database.recordLlmUsage({
        endpointId: binding.endpointId,
        runId: detail.run.id,
        stage: reviewed[0] ?? "TRIAGE",
        role: "manager",
        promptTokens: result.usage.promptTokens,
        completionTokens: result.usage.completionTokens,
        totalTokens: result.usage.totalTokens,
        estimated: result.usage.estimated,
      });
      this.onUsage?.(this.database.getQuotaState());
    } catch {
      // 用量落库失败不影响退回流程
    }

    if (!result.ok) {
      this.log({
        runId: detail.run.id,
        stage: reviewed[0] ?? "TRIAGE",
        level: "warn",
        message: `管理模型未能判断重做起点（${result.error ?? "未知错误"}），先重做被退回的阶段`,
      });
      return fallback;
    }
    const parsed = parseReviseDecision(result.text);
    if (!parsed) {
      this.log({
        runId: detail.run.id,
        stage: reviewed[0] ?? "TRIAGE",
        level: "warn",
        message: "管理模型的重做起点无法解析，先重做被退回的阶段",
      });
      return fallback;
    }
    return parsed;
  }

  private buildReview(
    runId: string,
    stageIds: readonly StageId[],
  ): { stages: StageId[]; files: ReviewFile[] } | null {
    const detail = this.requireRun(runId);
    const stages: StageId[] = [];
    const files: ReviewFile[] = [];
    const seen = new Set<string>();
    for (const stageId of stageIds) {
      const record = detail.stages.find((stage) => stage.stage === stageId);
      if (!record || record.status !== "succeeded") continue;
      const stageFiles = reviewFilesFromOutput(record.output);
      if (stageFiles.length === 0) continue;
      stages.push(stageId);
      for (const file of stageFiles) {
        // 同一文件在后出现的阶段优先（例如集成阶段覆盖）
        if (seen.has(file.path)) {
          const index = files.findIndex((item) => item.path === file.path);
          if (index >= 0) files[index] = file;
        } else {
          seen.add(file.path);
          files.push(file);
        }
      }
    }
    return stages.length > 0 && files.length > 0 ? { stages, files } : null;
  }

  /**
   * 每步确认：真实模型的业务阶段完成后暂停，等用户放行或退回修改。
   * 内置数据模式（OFF）不暂停：那是演示数据，没有 AI 工作值得审查。
   */
  private shouldPauseForStepReview(runId: string, pending: readonly StageId[]): boolean {
    if (!this.database.getStepReviewEnabled()) return false;
    const detail = this.requireRun(runId);
    if (detail.run.mode !== "real") return false;
    return pending.some((stageId) => STAGE_DEFINITION_MAP[stageId].role !== null);
  }

  listRuns(includeArchived = false): WorkflowRun[] {
    return this.database.listRuns(includeArchived);
  }

  /** 是否有未结束的运行（执行中/暂停/等回答/等确认）；用于执行期间锁定角色绑定 */
  hasActiveRuns(): boolean {
    const active = new Set(["running", "paused", "awaiting_review", "awaiting_input"]);
    return this.database.listRuns().some((run) => active.has(run.status));
  }

  /** 每步确认开关：运行中修改会在下一个阶段边界生效 */
  getStepReview(): boolean {
    return this.database.getStepReviewEnabled();
  }

  setStepReview(enabled: boolean): boolean {
    return this.database.setStepReviewEnabled(enabled);
  }

  /** 归档/恢复；运行中的任务必须先停止，避免删除它正在写入的数据 */
  setArchived(runId: unknown, archived: boolean): WorkflowRun {
    const detail = this.assertManageableRun(runId);
    return this.database.setRunArchived(detail.run.id, archived);
  }

  /** 永久删除历史运行；运行中的任务拒绝 */
  deleteRun(runId: unknown): void {
    const detail = this.assertManageableRun(runId);
    this.database.deleteRun(detail.run.id);
  }

  private assertManageableRun(runId: unknown): WorkflowRunDetail {
    if (typeof runId !== "string" || !runId) throw new Error("运行 ID 无效");
    const detail = this.requireRun(runId);
    if (detail.run.id === "manual-run") throw new Error("内置运行不能操作");
    if (
      detail.run.status === "running" ||
      detail.run.status === "awaiting_review" ||
      detail.run.status === "awaiting_input"
    ) {
      throw new Error("运行中的任务不能归档或删除，请先停止");
    }
    return detail;
  }

  getRun(runId: unknown): WorkflowRunDetail {
    if (typeof runId !== "string" || !runId) throw new Error("运行 ID 无效");
    const detail = this.database.getRun(runId);
    if (!detail) throw new Error("运行不存在或已被删除");
    return detail;
  }

  private async assertRunnable(action: "启动" | "续跑"): Promise<void> {
    const binding = await this.database.getRoleBindingState();
    if (binding.runnable) return;
    const reason = binding.issues
      .filter((issue) => issue.level === "blocking")
      .map((issue) => issue.message)
      .join("；");
    throw new Error(`无法${action}运行：${reason}`);
  }

  private requireRun(runId: string): WorkflowRunDetail {
    const detail = this.database.getRun(runId);
    if (!detail) throw new Error("运行不存在或已被删除");
    return detail;
  }

  private async waitForIdle(runId: string, timeoutMs: number): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (this.running.has(runId) && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 30));
    }
  }

  /**
   * 任务划分：TRIAGE 完成（或被跳过）后把计划固化到运行上，并跳过不需要的阶段。
   * 返回 true 表示任务划分官在提问，运行已进入等待回答状态。
   */
  private ensurePlan(runId: string): boolean {
    const detail = this.requireRun(runId);
    if (detail.run.plan) return false;

    const triage = detail.stages.find((stage) => stage.stage === "TRIAGE");
    if (!triage) return false;

    if (triage.status === "succeeded") {
      const draft = parseTriageDraft(triage.output);
      const normalized = normalizePlan(draft);
      return this.applyPlan(runId, normalized, draft?.questions ?? []);
    }

    if (triage.status === "skipped") {
      const normalized = normalizePlan(null, {
        fallbackReason: triage.error ?? "任务划分未执行，按完整流程执行",
      });
      this.applyPlan(runId, normalized, []);
      return false;
    }

    if (triage.status === "pending" || triage.status === "running") {
      // 真实模式且任务划分官没绑定时不调用模型，也不让 TRIAGE 失败触发 manager 兜底；
      // 内置数据模式不需要绑定，直接由模拟执行器给出计划
      const bound = this.database
        .listRoleBindings()
        .some((binding) => binding.role === "dispatcher" && Boolean(binding.endpointId));
      if (bound || detail.run.mode === "mock") return false;
      this.patchStage(triage, {
        status: "skipped",
        ok: true,
        error: "任务划分官未绑定，按完整流程执行",
        startedAt: null,
        finishedAt: Date.now(),
        durationMs: 0,
      });
      this.log({
        runId,
        stage: "TRIAGE",
        level: "warn",
        message: "任务划分官未绑定，本次按完整流程执行；绑定时可只跑需要的前端或后端阶段",
      });
      const normalized = normalizePlan(null, { fallbackReason: "任务划分官未绑定，按完整流程执行" });
      this.applyPlan(runId, normalized, []);
      return false;
    }

    return false;
  }

  private applyPlan(
    runId: string,
    normalized: NormalizedPlan,
    questions: { question: string; options: string[]; why: string }[],
  ): boolean {
    const detail = this.requireRun(runId);
    if (detail.run.plan) return false;

    this.database.updateRun(runId, { plan: normalized.plan });
    for (const skip of normalized.skipped) {
      const record = detail.stages.find((stage) => stage.stage === skip.id);
      // 已经执行完成的阶段不能改成跳过
      if (!record || record.status === "succeeded" || record.status === "skipped") continue;
      this.patchStage(record, {
        status: "skipped",
        ok: true,
        error: `已跳过：${skip.reason}`,
        startedAt: null,
        finishedAt: Date.now(),
        durationMs: 0,
      });
    }
    this.log({
      runId,
      stage: "TRIAGE",
      level: "action",
      message: `任务划分完成：${describePlan(normalized.plan)}；${describeRolePlan(normalized.plan)}`,
    });
    this.emit({ type: "run-updated", runId, run: this.requireRun(runId).run });

    if (questions.length === 0) return false;

    const runQuestions = toRunQuestions(questions, "TRIAGE");
    for (const question of runQuestions) {
      this.addMessage({
        runId,
        role: "ai",
        kind: "question",
        content: question.question,
        stage: "TRIAGE",
      });
    }
    this.database.updateRun(runId, {
      status: "awaiting_input",
      currentStage: "TRIAGE",
      questions: runQuestions,
      error: null,
    });
    this.emit({ type: "run-updated", runId, run: this.requireRun(runId).run });
    this.log({
      runId,
      stage: "TRIAGE",
      level: "warn",
      message: `任务划分官需要你确认 ${runQuestions.length} 个问题，回答后会带着答案继续`,
    });
    return true;
  }

  private async execute(
    runId: string,
    mode: WorkflowRun["mode"],
    failStages: { stage: StageId; times: number }[],
  ): Promise<void> {
    if (this.running.has(runId)) return;
    this.running.add(runId);
    const executor = this.createExecutor(mode, failStages);
    const controller = new AbortController();
    this.controllers.set(runId, controller);

    try {
      for (const group of STAGE_GROUPS) {
        // 任务划分完成后计划才生效；计划里的跳过阶段不参与执行
        if (this.ensurePlan(runId)) return;

        const detail = this.requireRun(runId);
        const pending = group.filter((stageId) => {
          const record = detail.stages.find((stage) => stage.stage === stageId);
          if (!record) return false;
          return record.status !== "succeeded" && record.status !== "skipped";
        });
        if (pending.length === 0) continue;

        const halt = this.halt.get(runId);
        if (halt === "cancel") {
          this.finish(runId, "cancelled", null);
          return;
        }
        if (halt === "pause") {
          this.markPaused(runId, pending[0] ?? detail.run.currentStage);
          return;
        }

        this.database.updateRun(runId, { currentStage: pending[0] ?? "DONE" });
        this.emit({ type: "run-updated", runId, run: this.requireRun(runId).run });

        // 同一分组内并行执行；任一阶段最终失败则整次运行失败
        const results = await Promise.all(
          pending.map((stageId) => this.runStage(runId, stageId, executor, controller.signal)),
        );

        const haltAfter = this.halt.get(runId);
        if (haltAfter === "cancel") {
          this.finish(runId, "cancelled", null);
          return;
        }
        if (haltAfter === "pause") {
          this.markPaused(runId, pending[0] ?? detail.run.currentStage);
          return;
        }

        const asked = results.find((result) => result.needsInput && result.asked);
        if (asked?.asked) {
          this.enterAwaitingInput(runId, asked.asked.stage, asked.asked.questions);
          return;
        }

        const failed = results.find((result) => !result.ok);
        if (failed) {
          this.finish(runId, "failed", failed.error ?? "阶段执行失败");
          return;
        }

        // 任务划分刚完成：先把计划（跳过阶段/提问）落下来，再决定是否暂停审查
        if (group.includes("TRIAGE") && this.ensurePlan(runId)) return;

        // 每步确认：AI 阶段完成后先停住，把审查与修改的机会交给用户
        const stepGate = this.shouldPauseForStepReview(runId, pending);
        const fileReview = this.buildReview(runId, pending);
        // 每步确认必须暂停：即使本阶段有文件但没选工作区，也要先给人看产出
        if (stepGate) {
          const workspace = this.database.getWorkspacePath();
          const files = fileReview?.files ?? [];
          const review: RunReview = {
            kind: "step",
            stages: fileReview?.stages ?? pending,
            files: workspace ? files : [],
            createdAt: Date.now(),
          };
          this.database.updateRun(runId, {
            status: "awaiting_review",
            currentStage: review.stages[0] ?? "DONE",
            review,
          });
          this.emit({ type: "run-updated", runId, run: this.requireRun(runId).run });
          this.log({
            runId,
            stage: review.stages[0] ?? "DONE",
            level: "action",
            message: `本阶段完成，等待你确认：可以放行，也可以退回修改后重做${
              review.files.length > 0 ? `（含 ${review.files.length} 个文件）` : ""
            }`,
          });
          return;
        }
        if (fileReview) {
          const workspace = this.database.getWorkspacePath();
          // 有工作区时，文件已在阶段完成时直接写入，不再停下来等“确认写入”；
          // 每步确认（stepGate）仍会暂停，让人审查/修改产出。
          if (!workspace) {
            this.emit({
              type: "stage-log",
              runId,
              stage: fileReview.stages[0] ?? pending[0] ?? "DONE",
              role: null,
              attempt: 0,
              level: "warn",
              message: "本阶段生成了文件，但尚未选择工作区；文件只保留在产出中，未写入磁盘",
            });
          }
        }
      }

      this.finish(runId, "completed", null);
    } catch (error) {
      this.finish(runId, "failed", error instanceof Error ? error.message : "引擎异常");
    } finally {
      this.running.delete(runId);
      this.halt.delete(runId);
      this.controllers.delete(runId);
    }
  }

  private markPaused(runId: string, stage: StageId): void {
    const detail = this.requireRun(runId);
    if (detail.run.status !== "paused") {
      this.database.updateRun(runId, { status: "paused", error: null });
      this.emit({ type: "run-updated", runId, run: this.requireRun(runId).run });
    }
    this.log({
      runId,
      stage,
      level: "warn",
      message: "运行已暂停：已完成的阶段保留，补充说明后从断点继续",
    });
  }

  private enterAwaitingInput(runId: string, stage: StageId, questions: AskUserQuestion[]): void {
    const runQuestions: RunQuestion[] = toRunQuestions(questions, stage);
    for (const question of runQuestions) {
      this.addMessage({
        runId,
        role: "ai",
        kind: "question",
        content: question.question,
        stage,
      });
    }
    this.database.updateRun(runId, {
      status: "awaiting_input",
      currentStage: stage,
      questions: runQuestions,
      error: null,
    });
    this.emit({ type: "run-updated", runId, run: this.requireRun(runId).run });
    this.log({
      runId,
      stage,
      level: "warn",
      message: `AI 需要补充信息（${runQuestions.length} 个问题）：回答后会自动继续本阶段`,
    });
  }

  private finish(runId: string, status: "completed" | "failed" | "cancelled", error: string | null): void {
    this.database.updateRun(runId, { status, error, review: null, questions: null });
    const detail = this.requireRun(runId);
    this.emit({ type: "run-updated", runId, run: detail.run });
    this.emit({ type: "run-finished", runId, run: detail.run });
  }

  private async runStage(
    runId: string,
    stageId: StageId,
    executor: StageExecutor,
    signal: AbortSignal,
  ): Promise<StageRunOutcome> {
    const definition = STAGE_DEFINITION_MAP[stageId];
    const detail = this.requireRun(runId);
    const record = detail.stages.find((stage) => stage.stage === stageId);
    if (!record) throw new Error(`阶段记录缺失：${stageId}`);

    const previous: Partial<Record<StageId, unknown>> = {};
    for (const stage of detail.stages) {
      if (stage.status === "succeeded") previous[stage.stage] = stage.output;
    }

    const startedAt = Date.now();
    // 退回修改后重做：保留上一版产出，交给模型做增量修改（否则它只能从零重写）
    const revisionOutput = record.output ?? null;
    this.patchStage(record, {
      role: definition.role,
      status: "running",
      attempts: 0,
      escalated: false,
      ok: false,
      output: null,
      error: null,
      startedAt,
      finishedAt: null,
      durationMs: 0,
    });

    // 无角色阶段（INIT / DONE）只执行一次；其余阶段重试 2 次后升级 manager
    const plan: { role: RoleId | null; escalated: boolean }[] = [];
    if (definition.role === null) {
      plan.push({ role: null, escalated: false });
    } else {
      for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt += 1) {
        plan.push({ role: definition.role, escalated: false });
      }
      plan.push({ role: "manager", escalated: true });
    }

    let attempt = 0;
    let lastError = "阶段执行失败";
    for (const step of plan) {
      const halt = this.halt.get(runId);
      if (halt === "cancel") {
        this.patchStage(record, {
          status: "skipped",
          finishedAt: Date.now(),
          durationMs: Date.now() - startedAt,
        });
        return { ok: false, error: "运行已取消" };
      }
      if (halt === "pause") {
        this.patchStage(record, {
          status: "pending",
          error: null,
          startedAt: null,
          finishedAt: null,
          durationMs: 0,
        });
        return { ok: false, paused: true };
      }

      attempt += 1;
      this.patchStage(record, {
        role: step.role,
        attempts: attempt,
        escalated: step.escalated,
        status: step.escalated ? "escalated" : "running",
      });

      const runMessages = this.database.listRunMessages(runId);
      const lastFeedback = [...runMessages]
        .reverse()
        .find((message) => message.role === "user" && message.kind === "guidance")?.content;
      const context: StageContext = {
        run: this.requireRun(runId).run,
        stage: definition,
        role: step.role,
        attempt,
        escalated: step.escalated,
        previous,
        previousError: step.escalated ? lastError : null,
        messages: runMessages,
        ...(revisionOutput !== null && revisionOutput !== undefined ? { revisionOutput } : {}),
        ...(lastFeedback ? { feedback: lastFeedback } : {}),
        signal,
        emit: (event) => this.emit(event),
      };

      const result = await executor.execute(context);

      if (result.ok) {
        const stageOutput = result.output ?? null;
        // 直接产出机制：有工作区时，阶段产出的文件立即写入工作区，
        // 不再等确认卡再写（确认卡只用于人工审查和保存修改）。
        const stageFiles = reviewFilesFromOutput(stageOutput);
        const alreadyWritten =
          Boolean(stageOutput) &&
          typeof stageOutput === "object" &&
          !Array.isArray(stageOutput) &&
          (stageOutput as Record<string, unknown>)._filesWritten === true;
        if (stageFiles.length > 0 && !alreadyWritten) {
          const workspace = this.database.getWorkspacePath();
          if (workspace) {
            try {
              const written = writeWorkspaceFiles(workspace, stageFiles);
              this.database.appendWrittenFiles(runId, written);
              if (stageOutput && typeof stageOutput === "object" && !Array.isArray(stageOutput)) {
                (stageOutput as Record<string, unknown>)._filesWritten = true;
              }
              this.log({
                runId,
                stage: stageId,
                level: "action",
                message: `已直接写入 ${written.length} 个文件到工作区：${written.slice(0, 8).join("、")}${
                  written.length > 8 ? "…" : ""
                }`,
              });
            } catch (error) {
              this.log({
                runId,
                stage: stageId,
                level: "warn",
                message: `文件直接写入失败：${error instanceof Error ? error.message : String(error)}`,
              });
            }
          }
        }
        this.patchStage(record, {
          role: step.role,
          status: "succeeded",
          ok: true,
          escalated: step.escalated,
          attempts: attempt,
          output: stageOutput,
          error: null,
          finishedAt: Date.now(),
          durationMs: Date.now() - startedAt,
        });
        return { ok: true };
      }

      // 模型主动提问：暂停等待用户回答，既不算失败也不触发升级
      if (result.needsInput && result.questions && result.questions.length > 0) {
        this.patchStage(record, {
          role: step.role,
          status: "pending",
          ok: false,
          escalated: false,
          attempts: Math.max(0, attempt - 1),
          output: null,
          error: null,
          startedAt: null,
          finishedAt: null,
          durationMs: 0,
        });
        return {
          ok: false,
          needsInput: true,
          asked: {
            stage: stageId,
            questions: result.questions.map((question) => ({
              question: question.question,
              options: question.options,
              why: question.why,
            })),
          },
        };
      }

      // 暂停打断在途调用：阶段回到待执行，不算失败次数
      if (this.halt.get(runId) === "pause") {
        this.patchStage(record, {
          status: "pending",
          error: null,
          startedAt: null,
          finishedAt: null,
          durationMs: 0,
          attempts: Math.max(0, attempt - 1),
        });
        return { ok: false, paused: true };
      }
      if (this.halt.get(runId) === "cancel") {
        this.patchStage(record, {
          status: "skipped",
          finishedAt: Date.now(),
          durationMs: Date.now() - startedAt,
        });
        return { ok: false, error: "运行已取消" };
      }

      lastError = result.error ?? "阶段执行失败";
      this.patchStage(record, {
        role: step.role,
        status: step.escalated ? "escalated" : "failed",
        ok: false,
        escalated: step.escalated,
        attempts: attempt,
        error: lastError,
        durationMs: Date.now() - startedAt,
      });
    }

    this.patchStage(record, {
      status: "failed",
      ok: false,
      error: lastError,
      finishedAt: Date.now(),
      durationMs: Date.now() - startedAt,
    });
    return { ok: false, error: `${definition.name}失败：${lastError}` };
  }

  private patchStage(record: StageRecord, patch: Parameters<AppDatabase["updateStage"]>[1]): void {
    this.database.updateStage(record.id, patch);
    const refreshed = this.database.getRun(record.runId)?.stages.find((stage) => stage.id === record.id);
    if (refreshed) {
      this.emit({ type: "stage-updated", runId: record.runId, stage: refreshed });
    }
  }
}




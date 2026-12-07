import { describeAction, parseAgentActions, parseAskUser } from "../shared/actions";
import { AI_LEVEL_DEFINITION_MAP, type AiLevel } from "../shared/ai-level";
import { requirementWithAttachments } from "../shared/attachments";
import { extractNaturalDevOutput, extractNaturalStageOutput } from "../shared/dev-output";
import { extractJsonCandidates, repairJsonValues, stripMarkdownFence } from "../shared/json-repair";
import {
  buildJsonRepairUserPrompt,
  buildSelfReviewFixPrompt,
  buildSelfReviewSystemPrompt,
  buildSelfReviewUserPrompt,
  buildStageSystemPrompt,
  buildStageUserPrompt,
  clipText,
  isDevOutputStage,
  JSON_REPAIR_SYSTEM_PROMPT,
  parseSelfReview,
  type SelfReviewResult,
} from "../shared/prompts";
import { ROLE_DEFINITION_MAP } from "../shared/roles";
import type { InterceptResult, QuotaState } from "../shared/types";
import { STAGE_DEFINITIONS, type StageId, type StageLogEvent, type StageStreamEvent } from "../shared/workflow";
import type { ActionInterceptor } from "./action-interceptor";
import type { AppDatabase } from "./database";
import { streamChat, type LlmMessage, type LlmUsage } from "./llm-client";
import { buildEngineStageOutput, type StageContext, type StageExecutor, type StageResult } from "./stage-executor";
import { workspaceTree } from "./workspace-files";

/** 单个阶段内「模型 → 动作 → 模型」的最大往返轮数（AI 程度未指定时的兜底） */
const MAX_ROUNDS = 6;
const MAX_ACTION_OUTPUT_CHARS = 6000;
const ACTION_KINDS = new Set(["execute_local", "search", "fetch_page", "read_file"]);
/** 定向 JSON 修复调用的输出上限：只需要重排结构，不需要重新创作 */
const JSON_REPAIR_MAX_TOKENS = 4096;

export interface LlmStageExecutorDeps {
  database: AppDatabase;
  interceptor: ActionInterceptor;
  fetchImpl?: typeof fetch;
  maxRounds?: number;
  /** 每次用量落库后回调，供主进程广播额度变化 */
  onUsage?: (state: QuotaState) => void;
  /** 覆盖数据库中的 AI 程度，供测试使用 */
  aiLevel?: AiLevel;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function isActionObject(value: unknown): boolean {
  const record = asRecord(value);
  if (typeof record?.action !== "string") return false;
  return ACTION_KINDS.has(record.action) || record.action === "ask_user";
}

/** 开发阶段是否拿到了至少一个完整文件；没有文件的对象不算有效产出 */
function hasStageFiles(output: Record<string, unknown>): boolean {
  const files = output.files;
  if (!Array.isArray(files)) return false;
  return files.some(
    (item) =>
      item &&
      typeof item === "object" &&
      typeof (item as Record<string, unknown>).path === "string" &&
      typeof (item as Record<string, unknown>).content === "string",
  );
}

/**
 * 从模型输出中提取阶段 JSON。
 * 优先使用修复后的候选：能本地修好的不再整阶段重试。
 */
export function extractStageOutputWithRepairs(text: string): {
  output: Record<string, unknown>;
  repairs: string[];
} | null {
  const candidates = [stripMarkdownFence(text), ...extractJsonCandidates(text)];
  for (const candidate of candidates) {
    for (const { value, repairs } of repairJsonValues(candidate)) {
      const record = asRecord(value);
      if (!record || isActionObject(record)) continue;
      return { output: record, repairs };
    }
  }
  return null;
}

/** 兼容旧调用：只返回阶段 JSON */
export function extractStageOutput(text: string): Record<string, unknown> | null {
  return extractStageOutputWithRepairs(text)?.output ?? null;
}

/** 把拦截器执行结果整理成回喂给模型的文本 */
export function formatActionResults(results: InterceptResult[]): string {
  const blocks = results.map((result, index) => {
    const head = `动作 ${index + 1}：${result.message || result.status}`;
    const body = result.output ? clipText(result.output, MAX_ACTION_OUTPUT_CHARS) : "（无输出）";
    return `${head}\n${body}`;
  });
  return `系统已执行你的动作，结果如下：\n\n${blocks.join("\n\n")}\n\n请基于以上真实结果继续，输出最终阶段 JSON。`;
}

const STAGE_LABELS: Readonly<Record<StageId, string>> = Object.fromEntries(
  STAGE_DEFINITIONS.map((definition) => [definition.id, definition.name]),
) as Record<StageId, string>;

/**
 * Step 5：真实阶段执行器。
 * 角色 → 绑定端点 → 提示词模板注入 → 流式调用 → 动作拦截执行 → JSON 修复。
 * 任何失败都返回 ok:false，由引擎按「连续 2 次失败升级 manager」处理。
 */
export class LlmStageExecutor implements StageExecutor {
  constructor(private readonly deps: LlmStageExecutorDeps) {}

  /** 把一次调用的 token 用量写入额度台账，并通知界面刷新 */
  private recordUsage(
    endpointId: string,
    runId: string,
    stage: StageId,
    role: string,
    usage: LlmUsage,
  ): void {
    try {
      this.deps.database.recordLlmUsage({
        endpointId,
        runId,
        stage,
        role,
        promptTokens: usage.promptTokens,
        completionTokens: usage.completionTokens,
        totalTokens: usage.totalTokens,
        estimated: usage.estimated,
      });
      this.deps.onUsage?.(this.deps.database.getQuotaState());
    } catch {
      // 用量落库失败不能影响阶段推进
    }
  }

  async execute(context: StageContext): Promise<StageResult> {
    const { run, stage, role, attempt, escalated, previous, signal } = context;
    const emit = context.emit ?? (() => undefined);

    if (!role) {
      return { ok: true, output: buildEngineStageOutput(run, stage) };
    }
    if (signal?.aborted) return { ok: false, error: "运行已取消" };

    const roleName = ROLE_DEFINITION_MAP[role].name;
    const binding = this.deps.database.listRoleBindings().find((item) => item.role === role);
    if (!binding?.endpointId) {
      return { ok: false, error: `角色「${roleName}」尚未绑定 API 端点` };
    }

    let endpoint: Awaited<ReturnType<AppDatabase["resolveEndpointForLlm"]>>;
    try {
      endpoint = await this.deps.database.resolveEndpointForLlm(binding.endpointId);
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : "读取端点失败" };
    }
    if (!endpoint.enabled) {
      return { ok: false, error: `角色「${roleName}」绑定的端点已停用` };
    }

    const level = this.deps.aiLevel ?? this.deps.database.getAiLevel();
    const levelDefinition = AI_LEVEL_DEFINITION_MAP[level];
    const selfReviewMode = levelDefinition.selfReview;
    const maxReviewRetries = levelDefinition.selfReviewMaxRetries;

    const searchConfig = this.deps.database.getSearchConfig();
    const workspace = this.deps.database.getWorkspacePath();
    const customization = this.deps.database.getRoleCustomization(role);
    // 附件摘录与需求一起进入每个角色/自审查的上下文，避免后半程忘掉用户资料
    const requirement = requirementWithAttachments(run.requirement, run.attachments);
    const messages: LlmMessage[] = [
      {
        role: "system",
        content: buildStageSystemPrompt({
          role,
          roleName,
          roleDuty: ROLE_DEFINITION_MAP[role].duty,
          stage,
          escalated,
          tools: this.deps.database.listTools(),
          searchEnabled: searchConfig.enabled,
          searchProvider: searchConfig.provider,
          customization: {
            style: customization.style,
            customPrompt: customization.customPrompt,
          },
          plan: run.plan,
        }),
      },
      {
        role: "user",
        content: buildStageUserPrompt({
          runId: run.id,
          projectName: run.projectName,
          requirement,
          stage,
          previous,
          previousLabels: STAGE_LABELS,
          plan: run.plan,
          ...(workspace
            ? { workspace: { path: workspace, tree: workspaceTree(workspace) } }
            : {}),
          ...((run.writtenFiles?.length ?? 0) > 0 ? { writtenFiles: run.writtenFiles } : {}),
          ...(context.revisionOutput !== undefined && context.revisionOutput !== null
            ? { revisionOutput: context.revisionOutput, feedback: context.feedback ?? "" }
            : {}),
          ...(context.messages && context.messages.length > 0 ? { messages: context.messages } : {}),
          ...(attempt > 1
            ? { retry: { attempt, previousError: context.previousError ?? "上一次输出无法解析为阶段 JSON" } }
            : {}),
        }),
      },
    ];

    const maxRounds = this.deps.maxRounds ?? Math.max(1, levelDefinition.maxRounds || MAX_ROUNDS);
    const reviews: SelfReviewResult[] = [];
    let reviewRound = 0;
    const devStage = isDevOutputStage(stage.id);
    // 开发阶段要写完整文件，MiniMax 这类推理模型会把大量预算花在思考上；
    // 先给足，仍然没产出/被截断时再翻倍重试（上限 32768）。
    let maxTokens = devStage ? 16_384 : 8_192;
    let tokenEscalations = 0;
    /** 模型通过 write_file / edit_file 动作直接写进工作区的文件 */
    const actionFiles: { path: string; content: string }[] = [];

    // 自审查不通过时回到这里重做，最多 maxReviewRetries 次
    for (;;) {
      let output: Record<string, unknown> | null = null;
      let lastRaw = "";
      let parseError = "";
      let repairAttempted = false;

      for (let round = 1; round <= maxRounds; round += 1) {
        if (signal?.aborted) return { ok: false, error: "运行已取消" };

        emit({
          type: "stage-log",
          runId: run.id,
          stage: stage.id,
          role,
          attempt,
          level: "info",
          message:
            reviewRound > 0
              ? `按自审查意见重做（第 ${reviewRound} 次）`
              : round === 1
                ? `调用 ${endpoint.model}`
                : `第 ${round} 轮补充调用`,
        });

        const result = await streamChat(
          {
            endpoint: { provider: endpoint.provider, baseUrl: endpoint.baseUrl, model: endpoint.model },
            apiKey: endpoint.apiKey,
            messages,
            maxTokens,
            ...(signal ? { signal } : {}),
            onDelta: (delta) =>
              emit({
                type: "stage-stream",
                runId: run.id,
                stage: stage.id,
                role,
                attempt,
                text: delta.text,
                reasoning: delta.reasoning,
              }),
          },
          this.deps.fetchImpl ? { fetchImpl: this.deps.fetchImpl } : {},
        );

        if (!result.ok) {
          this.recordUsage(binding.endpointId, run.id, stage.id, role, result.usage);
          if (signal?.aborted) return { ok: false, error: "运行已取消" };
          // 有些供应商不接受较大的 max_tokens；回退一档再试，别直接判阶段失败
          if (maxTokens > 8_192 && /max[_ ]?tokens|maximum|too large|exceed|上限/i.test(result.error ?? "")) {
            const nextTokens = Math.max(8_192, Math.floor(maxTokens / 2));
            emit({
              type: "stage-log",
              runId: run.id,
              stage: stage.id,
              role,
              attempt,
              level: "warn",
              message: `模型不接受 ${maxTokens} 的输出上限，回退到 ${nextTokens} 重试`,
            });
            maxTokens = nextTokens;
            continue;
          }
          return { ok: false, error: result.error ?? "模型调用失败" };
        }

        this.recordUsage(binding.endpointId, run.id, stage.id, role, result.usage);
        lastRaw = result.text;
        // 有些模型（MiniMax 等）只把内容写进 reasoning_content，正文为空；
        // 正文为空时用思考内容兜底，避免「明明有输出却被判无产出」。
        const fromReasoning = !result.text.trim() && result.reasoning.trim().length > 0;
        const outputText = result.text.trim() ? result.text : result.reasoning;

        // 只有思考、没有正文 / 输出被截断：先把预算翻倍再来一次，而不是当成格式失败
        const reasoningOnly = !result.text.trim() && result.reasoning.trim().length > 0;
        const truncated = result.finishReason === "length" || result.finishReason === "max_tokens";
        if ((reasoningOnly || truncated) && tokenEscalations < 2 && maxTokens < 32_768) {
          tokenEscalations += 1;
          const nextTokens = Math.min(maxTokens * 2, 32_768);
          emit({
            type: "stage-log",
            runId: run.id,
            stage: stage.id,
            role,
            attempt,
            level: "warn",
            message: `模型${
              reasoningOnly ? "只输出了思考过程、没有正文" : `输出被截断（${result.finishReason}）`
            }，把输出上限从 ${maxTokens} 提到 ${nextTokens} 重试`,
          });
          maxTokens = nextTokens;
          messages.push({
            role: "user",
            content: devStage
              ? "上一次回复只输出了思考过程或中途被截断，没有可用的文件。不要再分析、不要解释，直接输出第一个文件：第一行是「### 相对路径」，紧跟着完整代码块。"
              : "上一次回复只输出了思考过程或中途被截断，没有最终产出。不要再解释，直接输出完整成果。",
          });
          continue;
        }

        // 1) 模型反问：暂停等待用户补充信息，不算失败、不触发升级
        const questions = parseAskUser(result.text);
        if (questions.length > 0) {
          emit({
            type: "stage-log",
            runId: run.id,
            stage: stage.id,
            role,
            attempt,
            level: "warn",
            message: `模型需要你确认 ${questions.length} 个问题，运行将暂停等待回答`,
          });
          return { ok: false, needsInput: true, questions };
        }

        // 2) 动作：执行后回喂，继续下一轮
        const actions = parseAgentActions(result.text);
        if (actions.length > 0 && round < maxRounds) {
          // 需要工作区外/更高权限：先暂停，把申请交给用户确认，不擅自执行
          const accessRequest = actions.find((action) => action.action === "request_access");
          if (accessRequest) {
            return {
              ok: false,
              needsInput: true,
              questions: [
                {
                  question: `AI 需要${
                    accessRequest.kind === "elevated" ? "更高权限" : "访问工作区外的资源"
                  }：${accessRequest.reason}${accessRequest.path ? `（${accessRequest.path}）` : ""}`,
                  options: ["允许，我会调整工作区或权限", "拒绝"],
                  why: "超出当前工作区/权限边界，必须由你确认；确认后再继续本阶段",
                },
              ],
            };
          }
          const results: InterceptResult[] = [];
          for (const action of actions) {
            if (signal?.aborted) return { ok: false, error: "运行已取消" };
            const label = describeAction(action);
            emit({ type: "stage-log", runId: run.id, stage: stage.id, role, attempt, level: "action", message: label });
            const outcome = await this.deps.interceptor.handle(action, run.id);
            if (outcome.ok && outcome.file) actionFiles.push(outcome.file);
            results.push(outcome);
            emit({
              type: "stage-log",
              runId: run.id,
              stage: stage.id,
              role,
              attempt,
              level: outcome.ok ? "info" : "warn",
              message: `${label} → ${outcome.status}：${outcome.message}`,
            });
          }
          messages.push({ role: "assistant", content: result.text });
          messages.push({ role: "user", content: formatActionResults(results) });
          continue;
        }

        // 3) 阶段产出：前端/后端优先按文件解析；其余阶段按阶段 JSON（先本地修复）
        /** 把 write_file/edit_file 动作写过的文件挂到阶段产出上，供确认卡/报告展示 */
        const attachActionFiles = (value: Record<string, unknown>): Record<string, unknown> => {
          if (actionFiles.length === 0) return value;
          const existing = Array.isArray(value.files)
            ? (value.files as { path?: unknown }[]).filter((item) => item && typeof item === "object")
            : [];
          const merged = [...existing];
          for (const file of actionFiles) {
            if (!merged.some((item) => item.path === file.path)) merged.push(file);
          }
          return { ...value, files: merged, _filesWritten: true };
        };
        const parsed = extractStageOutputWithRepairs(outputText);
        if (parsed && (!devStage || hasStageFiles(parsed.output))) {
          output = attachActionFiles({ ...parsed.output, ...(fromReasoning ? { _fromReasoning: true } : {}) });
          // 任何阶段都可以产出文件：JSON 里没带 files 时，从正文的文件块补上
          if (!hasStageFiles(output)) {
            const naturalFiles = extractNaturalDevOutput(outputText);
            if (naturalFiles && naturalFiles.files.length > 0) {
              output = {
                ...output,
                files: naturalFiles.files,
                blockers:
                  Array.isArray(output.blockers) && output.blockers.length > 0
                    ? output.blockers
                    : naturalFiles.blockers,
              };
            }
          }
          if (parsed.repairs.length > 0) {
            output._jsonRepair = { mode: "local", steps: parsed.repairs };
            emit({
              type: "stage-log",
              runId: run.id,
              stage: stage.id,
              role,
              attempt,
              level: "info",
              message: `输出格式不严格，已在本地修复（${parsed.repairs.join("、")}），没有触发重试或兜底`,
            });
          }
          break;
        }

        // 前端/后端：直接输出文件即可，不再逼模型把代码塞进 JSON 转义
        if (devStage) {
          const natural = extractNaturalDevOutput(outputText);
          if (natural) {
            output = {
              files: natural.files,
              blockers: natural.blockers,
              _naturalOutput: true,
              ...(fromReasoning ? { _fromReasoning: true } : {}),
            };
            emit({
              type: "stage-log",
              runId: run.id,
              stage: stage.id,
              role,
              attempt,
              level: "info",
              message: `已按文件格式提取 ${natural.files.length} 个文件（无需 JSON 转义）：${natural.files
                .map((file) => file.path)
                .slice(0, 6)
                .join("、")}`,
            });
            break;
          }
        }

        // 其它阶段（任务划分除外）：说明/报告/设计稿也直接收，格式不限
        if (!devStage && stage.id !== "TRIAGE") {
          const natural = extractNaturalStageOutput(outputText);
          if (natural) {
            output = attachActionFiles({ ...natural, ...(fromReasoning ? { _fromReasoning: true as const } : {}) });
            emit({
              type: "stage-log",
              runId: run.id,
              stage: stage.id,
              role,
              attempt,
              level: "info",
              message: `已按自然产出接收（无需 JSON）${
                natural.files && natural.files.length > 0 ? `：含 ${natural.files.length} 个文件` : ""
              }`,
            });
            break;
          }
        }

        // 模型用 write_file/edit_file 动作写了文件、但正文只是总结时，也要算有效产出
        if (stage.id !== "TRIAGE" && actionFiles.length > 0) {
          output = attachActionFiles({
            summary: outputText.trim().slice(0, 12_000),
            _naturalOutput: true,
            ...(fromReasoning ? { _fromReasoning: true } : {}),
          });
          emit({
            type: "stage-log",
            runId: run.id,
            stage: stage.id,
            role,
            attempt,
            level: "info",
            message: `已按文件动作接收 ${actionFiles.length} 个文件：${actionFiles
              .map((file) => file.path)
              .slice(0, 6)
              .join("、")}`,
          });
          break;
        }

        parseError = devStage
          ? "模型没有给出可解析的代码文件"
          : stage.id === "TRIAGE"
            ? "任务划分输出无法解析为计划 JSON"
            : "模型没有给出可用产出";
        // 开发阶段不做 JSON 修复；其它阶段只有在自然产出也没被接收时，才做一次定向修复
        if (!devStage && !repairAttempted && lastRaw) {
          repairAttempted = true;
          const repaired = await this.repairJsonOutput({
            runId: run.id,
            stage,
            role,
            attempt,
            endpointId: binding.endpointId,
            endpoint: { provider: endpoint.provider, baseUrl: endpoint.baseUrl, model: endpoint.model },
            apiKey: endpoint.apiKey,
            raw: lastRaw,
            emit,
            ...(signal ? { signal } : {}),
          });
          if (repaired) {
            output = repaired;
            break;
          }
        }

        messages.push({
          role: "user",
          content: devStage
            ? `系统提示：没有从你上一条回复里识别到完整代码文件。请按下面的格式输出，每个文件一段：
### 相对路径（例如 index.html）
\`\`\`html
文件完整内容
\`\`\`
不要只给摘要、不要省略号、不要把代码塞进 JSON 字符串。`
            : stage.id === "TRIAGE"
              ? `系统提示：你上一条回复不是可解析的任务划分 JSON。请只输出单个 JSON 对象本身，不要解释文字、不要 markdown 代码块、不要尾逗号。`
              : `系统提示：没有从你上一条回复里识别到可用产出。请直接输出完整成果：优先写成文件（「### 相对路径」+ 代码块），文件之外再给说明；不要只给摘要。如果用 JSON，必须是完整合法的 JSON。`,
        });
      }

      if (!output) {
        return {
          ok: false,
          error:
            parseError && lastRaw
              ? `${parseError}${stage.id === "TRIAGE" || repairAttempted ? "（已尝试本地修复与定向修复）" : ""}`
              : `「${stage.name}」在 ${maxRounds} 轮内未给出${devStage ? "可解析的代码文件" : stage.id === "TRIAGE" ? "任务划分 JSON" : "可用产出"}`,
        };
      }

      if (escalated && !output._escalation) {
        output._escalation = {
          from: stage.role ?? "",
          reason: context.previousError ?? "原角色连续失败或输出无法解析",
          fix: "由管理模型接管重做该阶段",
        };
      }

      // 不做自审查时直接返回
      if (selfReviewMode === "off") {
        return { ok: true, output };
      }

      const review = await this.runSelfReview({
        runId: run.id,
        stage,
        role,
        attempt,
        roleName,
        requirement,
        output,
        endpoint,
        apiKey: endpoint.apiKey,
        endpointId: binding.endpointId,
        emit,
        ...(signal ? { signal } : {}),
      });
      reviews.push(review);

      if (review.verdict !== "FAIL") {
        output._selfReview = {
          level,
          mode: selfReviewMode,
          rounds: reviews.length,
          verdict: review.verdict,
          issues: review.issues,
          history: reviews,
        };
        return { ok: true, output };
      }

      // record 模式只记录问题，不重做
      if (selfReviewMode === "record" || reviewRound >= maxReviewRetries) {
        output._selfReview = {
          level,
          mode: selfReviewMode,
          rounds: reviews.length,
          verdict: review.verdict,
          issues: review.issues,
          history: reviews,
        };
        if (selfReviewMode === "enforce") {
          return {
            ok: false,
            error: `自审查未通过（已重做 ${reviewRound} 次）：${review.issues.join("；") || "未给出具体问题"}`,
          };
        }
        return { ok: true, output };
      }

      // enforce 模式：把问题清单回喂给作者模型重做
      reviewRound += 1;
      messages.push({ role: "assistant", content: JSON.stringify(output) });
      messages.push({ role: "user", content: buildSelfReviewFixPrompt(review.issues, review.fix) });
    }
  }

  /**
   * 定向 JSON 修复：只在阶段输出解析失败时调用一次，提示词极小、输出上限低。
   * 相比「整阶段重试 + manager 兜底」，这是一次成本低得多的补救。
   */
  private async repairJsonOutput(input: {
    runId: string;
    stage: StageContext["stage"];
    role: NonNullable<StageContext["role"]>;
    attempt: number;
    endpointId: string;
    endpoint: { provider: Awaited<ReturnType<AppDatabase["resolveEndpointForLlm"]>>["provider"]; baseUrl: string; model: string };
    apiKey: string;
    raw: string;
    emit: (event: StageLogEvent | StageStreamEvent) => void;
    signal?: AbortSignal;
  }): Promise<Record<string, unknown> | null> {
    input.emit({
      type: "stage-log",
      runId: input.runId,
      stage: input.stage.id,
      role: input.role,
      attempt: input.attempt,
      level: "warn",
      message: "阶段 JSON 解析失败，先用一次定向修复（只修结构，不重做阶段）",
    });

    const result = await streamChat(
      {
        endpoint: input.endpoint,
        apiKey: input.apiKey,
        messages: [
          { role: "system", content: JSON_REPAIR_SYSTEM_PROMPT },
          { role: "user", content: buildJsonRepairUserPrompt(input.raw) },
        ],
        maxTokens: JSON_REPAIR_MAX_TOKENS,
        temperature: 0,
        ...(input.signal ? { signal: input.signal } : {}),
      },
      this.deps.fetchImpl ? { fetchImpl: this.deps.fetchImpl } : {},
    );

    this.recordUsage(input.endpointId, input.runId, input.stage.id, input.role, result.usage);

    if (!result.ok) {
      input.emit({
        type: "stage-log",
        runId: input.runId,
        stage: input.stage.id,
        role: input.role,
        attempt: input.attempt,
        level: "warn",
        message: `定向修复调用失败：${result.error ?? "未知错误"}`,
      });
      return null;
    }

    for (const { value } of repairJsonValues(result.text)) {
      const record = asRecord(value);
      if (!record || isActionObject(record)) continue;
      if (typeof record._repair_failed === "string") return null;
      record._jsonRepair = { mode: "model", note: "定向修复：只重排结构，未重做阶段" };
      input.emit({
        type: "stage-log",
        runId: input.runId,
        stage: input.stage.id,
        role: input.role,
        attempt: input.attempt,
        level: "info",
        message: "定向修复成功，本阶段不需要整段重跑",
      });
      return record;
    }

    input.emit({
      type: "stage-log",
      runId: input.runId,
      stage: input.stage.id,
      role: input.role,
      attempt: input.attempt,
      level: "warn",
      message: "定向修复仍无法解析，按原失败路径重试",
    });
    return null;
  }

  /** 调用模型对阶段产出做自审查；调用失败时按 UNKNOWN 处理，不阻断阶段 */
  private async runSelfReview(input: {
    runId: string;
    stage: StageContext["stage"];
    role: NonNullable<StageContext["role"]>;
    attempt: number;
    roleName: string;
    requirement: string;
    output: Record<string, unknown>;
    endpoint: { provider: Awaited<ReturnType<AppDatabase["resolveEndpointForLlm"]>>["provider"]; baseUrl: string; model: string };
    apiKey: string;
    endpointId: string;
    emit: (event: StageLogEvent | StageStreamEvent) => void;
    signal?: AbortSignal;
  }): Promise<SelfReviewResult> {
    const { emit } = input;
    emit({
      type: "stage-log",
      runId: input.runId,
      stage: input.stage.id,
      role: input.role,
      attempt: input.attempt,
      level: "info",
      message: "AI 自审查：检查产出是否符合阶段契约",
    });

    const result = await streamChat(
      {
        endpoint: input.endpoint,
        apiKey: input.apiKey,
        messages: [
          { role: "system", content: buildSelfReviewSystemPrompt(input.stage) },
          {
            role: "user",
            content: buildSelfReviewUserPrompt({
              stage: input.stage,
              roleName: input.roleName,
              requirement: input.requirement,
              output: input.output,
            }),
          },
        ],
        maxTokens: 2048,
        ...(input.signal ? { signal: input.signal } : {}),
        onDelta: (delta) =>
          emit({
            type: "stage-stream",
            runId: input.runId,
            stage: input.stage.id,
            role: input.role,
            attempt: input.attempt,
            text: delta.text,
            reasoning: delta.reasoning,
          }),
      },
      this.deps.fetchImpl ? { fetchImpl: this.deps.fetchImpl } : {},
    );

    this.recordUsage(input.endpointId, input.runId, input.stage.id, input.role, result.usage);

    if (!result.ok) {
      emit({
        type: "stage-log",
        runId: input.runId,
        stage: input.stage.id,
        role: input.role,
        attempt: input.attempt,
        level: "warn",
        message: `自审查调用失败，按未审查处理：${result.error ?? "未知错误"}`,
      });
      return { verdict: "UNKNOWN", issues: [], fix: "" };
    }

    const review = parseSelfReview(result.text);
    emit({
      type: "stage-log",
      runId: input.runId,
      stage: input.stage.id,
      role: input.role,
      attempt: input.attempt,
      level: review.verdict === "FAIL" ? "warn" : "info",
      message:
        review.verdict === "FAIL"
          ? `自审查未通过：${review.issues.join("；") || "未给出具体问题"}`
          : review.verdict === "PASS"
            ? "自审查通过"
            : "自审查结果无法解析，按未审查处理",
    });
    return review;
  }
}



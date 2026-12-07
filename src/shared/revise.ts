/**
 * 退回修改的「起点判定」。
 *
 * 用户只负责说「哪里不对 / 想改成什么」，具体从哪个阶段开始改由管理模型判断：
 * 问题在上游（需求/PRD/设计/契约）就回到上游并把依赖它的阶段一起重做；
 * 只是局部实现调整就只重做受影响的下游阶段。
 */

import { parseJsonObjectLoose } from "./json-repair";
import type { RunPlan, StageId } from "./workflow";
import { STAGE_DEFINITION_MAP, STAGE_DEFINITIONS } from "./workflow";
import type { RoleId } from "./roles";
import { ROLE_DEFINITION_MAP } from "./roles";

export type ReviseMode = "auto" | "current" | "restart";

export interface ReviseDecision {
  /** rework=从 startFrom 起把依赖阶段一起重做；patch=只重做 targets */
  mode: "rework" | "patch";
  startFrom: StageId;
  targets: StageId[];
  reason: string;
  instructions: string;
  source: "manager" | "fallback" | "manual";
}

export const REVISE_OUTPUT_CONTRACT = `{
  "scope": "rework|patch",
  "start_from": "STAGE_ID",
  "targets": ["STAGE_ID"],
  "reason": "为什么从这里开始改",
  "instructions": "交给负责角色的修改要求，写成可执行的清单"
}`;

/** 可以重做的阶段（INIT/DONE 不允许作为起点） */
const REVISABLE_STAGE_IDS = STAGE_DEFINITIONS.filter(
  (definition) => definition.id !== "INIT" && definition.id !== "DONE",
).map((definition) => definition.id);

const REVISABLE = new Set<StageId>(REVISABLE_STAGE_IDS);

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function textOf(value: unknown, max = 2000): string {
  return typeof value === "string" ? value.trim().slice(0, max) : "";
}

function stageIdOf(value: unknown): StageId | null {
  const id = textOf(value, 40).toUpperCase();
  return REVISABLE.has(id as StageId) ? (id as StageId) : null;
}

function stageList(value: unknown): StageId[] {
  if (!Array.isArray(value)) return [];
  const ids: StageId[] = [];
  for (const item of value) {
    const id = stageIdOf(item);
    if (id && !ids.includes(id)) ids.push(id);
    if (ids.length >= 12) break;
  }
  return ids;
}

/** 阶段在状态机中的先后顺序，用于排序与「之后」判断 */
export function stageIndex(stageId: StageId): number {
  return STAGE_DEFINITIONS.findIndex((definition) => definition.id === stageId);
}

/** 解析管理模型给出的退回范围；形状不合法时返回 null，由引擎兜底 */
export function parseReviseDecision(raw: unknown): ReviseDecision | null {
  const record = asRecord(raw) ?? parseJsonObjectLoose(typeof raw === "string" ? raw : "");
  if (!record) return null;

  const startFrom = stageIdOf(record.start_from ?? record.startFrom ?? record.restart_from ?? record.stage);
  const scope = textOf(record.scope ?? record.mode, 20).toLowerCase();
  const targets = stageList(record.targets ?? record.stages);
  const reason = textOf(record.reason ?? record.why, 600);
  const instructions = textOf(record.instructions ?? record.fix ?? record.how, 4000);

  if (!startFrom && targets.length === 0) return null;

  const mode: ReviseDecision["mode"] = scope === "patch" ? "patch" : scope === "rework" ? "rework" : targets.length > 0 ? "patch" : "rework";

  return {
    mode,
    startFrom: startFrom ?? targets[0]!,
    targets: targets.length > 0 ? targets : [startFrom!],
    reason,
    instructions,
    source: "manager",
  };
}

/** 纯规则兜底：只重做当前被退回的阶段 */
export function fallbackRevision(reviewed: readonly StageId[], reason: string): ReviseDecision {
  const startFrom = reviewed[0] ?? "TRIAGE";
  return {
    mode: "patch",
    startFrom,
    targets: reviewed.length > 0 ? [...reviewed] : [startFrom],
    reason,
    instructions: "",
    source: "fallback",
  };
}

/** 用户选择「只重做本步」 */
export function currentRevision(reviewed: readonly StageId[]): ReviseDecision {
  const decision = fallbackRevision(reviewed, "只重做当前阶段");
  return { ...decision, source: "manual" };
}

/** 用户选择「全部打回」 */
export function restartRevision(): ReviseDecision {
  return {
    mode: "rework",
    startFrom: "TRIAGE",
    targets: ["TRIAGE"],
    reason: "用户选择全部打回，从任务划分重新判断",
    instructions: "",
    source: "manual",
  };
}

export interface RevisePromptInput {
  requirement: string;
  plan: RunPlan | null;
  stages: {
    id: StageId;
    role: RoleId | null;
    status: string;
    summary: string;
  }[];
  reviewed: StageId[];
  feedback: string;
}

export function buildReviseSystemPrompt(): string {
  return [
    "【变更路由】你是团队的技术负责人，负责判断一次退回修改应该从哪个阶段开始。",
    "用户会给出不满意的阶段和修改意见；你要判断问题的根因在上游还是下游，并给出重做范围。",
    "【判断规则】",
    "1. 只是本阶段表达的细节问题（措辞、缺字段、格式）→ scope=patch，start_from 指向被退回的阶段。",
    "2. 需求理解错了、PRD/用户故事被推翻、UI 结构或接口契约需要改 → scope=rework，从被影响的最上游阶段开始，依赖它的后续阶段一起重做。",
    "3. 修改只影响某个下游实现（例如只改前端样式、只给已有接口加字段）→ scope=patch，targets 指向那个下游阶段。",
    "4. 如果用户想整体重来或范围判断错了 → start_from 用 TRIAGE。",
    "5. 不要返回 INIT 或 DONE；targets 必须是真实存在的阶段 ID。",
    "【输出格式】只输出一个 JSON 对象，不要解释：",
    REVISE_OUTPUT_CONTRACT,
    `可用阶段：${REVISABLE_STAGE_IDS.join("、")}`,
  ].join("\n\n");
}

export function buildReviseUserPrompt(input: RevisePromptInput): string {
  const planLine = input.plan
    ? `范围：${input.plan.summary}${input.plan.skipped.length > 0 ? `；已跳过：${input.plan.skipped.map((item) => item.id).join("、")}` : ""}`
    : "尚未形成任务划分计划";
  const stageLines = input.stages
    .filter((stage) => stage.status !== "pending")
    .map((stage) => {
      const definition = STAGE_DEFINITION_MAP[stage.id];
      const roleName = stage.role ? ROLE_DEFINITION_MAP[stage.role].name : "引擎";
      return `- ${stage.id}（${definition.name}，${roleName}，${stage.status}）：${stage.summary || "无摘要"}`;
    });
  return [
    `原始需求：${input.requirement}`,
    `任务划分：${planLine}`,
    `已完成/已执行阶段：\n${stageLines.join("\n") || "（无）"}`,
    `本次用户退回的阶段：${input.reviewed.join("、")}`,
    `用户修改意见：${input.feedback}`,
    "请判断从哪个阶段开始改，并输出 JSON。",
  ].join("\n\n");
}

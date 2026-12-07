import type { RoleId } from "./roles";
import type { RunAttachment, WorkflowAttachmentInput } from "./attachments";

export const STAGE_IDS = [
  "INIT",
  "TRIAGE",
  "RESEARCH",
  "ANALYSIS",
  "UI_DESIGN",
  "TASK_DIVISION",
  "DEV_BACKEND",
  "DEV_FRONTEND",
  "TEST_PLAN",
  "INTEGRATION",
  "TESTING",
  "ACCEPTANCE",
  "DONE",
] as const;

export type StageId = (typeof STAGE_IDS)[number];

export interface StageDefinition {
  id: StageId;
  name: string;
  /** 负责该阶段的角色；INIT 与 DONE 由引擎自身处理 */
  role: RoleId | null;
  description: string;
  /** 同一 group 内的阶段并行执行，group 之间顺序执行 */
  group: number;
}

/**
 * 阶段顺序与文档第六章状态机一致：
 * TRIAGE 先判断范围，决定后续阶段是否真的需要执行；
 * TASK_DIVISION 之后 DEV_BACKEND / DEV_FRONTEND / TEST_PLAN 并行，汇聚到 INTEGRATION。
 */
export const STAGE_DEFINITIONS: readonly StageDefinition[] = [
  { id: "INIT", name: "初始化", role: null, description: "校验角色绑定与搜索配置，建立运行上下文", group: 0 },
  {
    id: "TRIAGE",
    name: "任务划分",
    role: "dispatcher",
    description: "判断需求范围，决定哪些阶段必须执行、哪些可以跳过，并列出仍需用户确认的问题",
    group: 1,
  },
  { id: "RESEARCH", name: "市场调研", role: "researcher", description: "联网搜索、抓取竞品、输出调研报告", group: 2 },
  { id: "ANALYSIS", name: "需求分析", role: "product", description: "结合调研报告输出 PRD 与用户故事", group: 3 },
  { id: "UI_DESIGN", name: "UI 设计", role: "uiux", description: "生成 UI 结构与参考组件", group: 4 },
  { id: "TASK_DIVISION", name: "任务拆解", role: "architect", description: "拆分前后端任务并定义接口契约", group: 5 },
  { id: "DEV_BACKEND", name: "后端开发", role: "backend", description: "实现 API、数据层与业务逻辑", group: 6 },
  { id: "DEV_FRONTEND", name: "前端开发", role: "frontend", description: "实现 UI、交互与移动端构建", group: 6 },
  { id: "TEST_PLAN", name: "测试计划", role: "tester", description: "生成测试用例与本地执行命令", group: 6 },
  { id: "INTEGRATION", name: "集成", role: "architect", description: "合并前后端与测试产物，处理冲突", group: 7 },
  { id: "TESTING", name: "测试执行", role: "tester", description: "本地执行自动化测试并给出结论", group: 8 },
  { id: "ACCEPTANCE", name: "验收", role: "acceptance", description: "对照任务划分的交付物与 PRD 逐条验收并打分；只做调研/设计时以对应交付物为验收对象", group: 9 },
  { id: "DONE", name: "完成", role: null, description: "汇总产物并结束运行", group: 10 },
] as const;

export const STAGE_DEFINITION_MAP: Readonly<Record<StageId, StageDefinition>> = Object.fromEntries(
  STAGE_DEFINITIONS.map((definition) => [definition.id, definition]),
) as Record<StageId, StageDefinition>;

/** 按 group 升序排列的阶段分组，用于顺序推进与并行执行 */
export const STAGE_GROUPS: readonly (readonly StageId[])[] = (() => {
  const groups = new Map<number, StageId[]>();
  for (const definition of STAGE_DEFINITIONS) {
    const bucket = groups.get(definition.group);
    if (bucket) bucket.push(definition.id);
    else groups.set(definition.group, [definition.id]);
  }
  return [...groups.entries()].sort((a, b) => a[0] - b[0]).map(([, stages]) => stages);
})();

export function isStageId(value: unknown): value is StageId {
  return typeof value === "string" && (STAGE_IDS as readonly string[]).includes(value);
}

/**
 * running      正在执行
 * paused       用户打断，保留已完成阶段，补充说明后可继续
 * awaiting_input   AI 反过来提问，等待用户回答
 * awaiting_review  阶段产出文件，等待用户确认写入工作区
 */
export type RunStatus =
  | "running"
  | "paused"
  | "awaiting_input"
  | "awaiting_review"
  | "completed"
  | "failed"
  | "cancelled";

export type StageStatus = "pending" | "running" | "succeeded" | "failed" | "escalated" | "skipped";

/** 阶段产出中待用户确认写入工作区的文件 */
export interface ReviewFile {
  path: string;
  content: string;
}

export interface RunReview {
  /** files=等待确认写入的文件；step=每步确认闸门，审查本阶段产出 */
  kind: "files" | "step";
  stages: StageId[];
  files: ReviewFile[];
  createdAt: number;
}

/** AI 主动向用户提出的问题；回答后清空 */
export interface RunQuestion {
  id: string;
  stage: StageId;
  question: string;
  options: string[];
  why: string;
  createdAt: number;
}

export type RunMessageKind = "guidance" | "answer" | "question" | "decision";

/** 运行内的人机对话：用户补充说明、用户回答、AI 提问 */
export interface RunMessage {
  id: string;
  runId: string;
  role: "user" | "ai";
  kind: RunMessageKind;
  content: string;
  stage: StageId | null;
  createdAt: number;
}

/** 任务划分官对某个阶段给出的结论 */
export interface RunPlanStage {
  id: StageId;
  needed: boolean;
  reason: string;
}

/**
 * 任务划分是「划分给角色」，不是划分给某个模型实例。
 * 同一角色可以绑定不同的模型/端点，但任务与交接契约只认角色。
 */
export interface RunPlanRole {
  role: RoleId;
  needed: boolean;
  reason: string;
  /** 该角色在本项目里具体要做的任务 */
  tasks: string[];
  /** 需要先拿到哪些角色的产出 */
  dependsOn: RoleId[];
}

/** 任务划分官判断的工程现状：已经有什么、还缺什么 */
export interface RunProjectState {
  existing: string[];
  missing: string[];
}

/** 任务划分官给出的执行范围；运行创建后固化，后续角色都以此为准 */
export interface RunPlan {
  scope: string;
  summary: string;
  deliverables: string[];
  assumptions: string[];
  /** 按角色分配的任务（主口径） */
  roles: RunPlanRole[];
  /** 由角色任务派生出的阶段取舍（引擎执行用） */
  stages: RunPlanStage[];
  /** 实际被跳过的阶段与原因（引擎按依赖规则归一化后得出） */
  skipped: { id: StageId; reason: string }[];
  /** 任务划分时看到的工程现状 */
  projectState: RunProjectState;
  /** 计划来自模型还是引擎兜底 */
  source: "triage" | "fallback";
  createdAt: number;
}

export interface StageRecord {
  id: string;
  runId: string;
  stage: StageId;
  /** 实际执行该阶段的角色，升级后为 manager */
  role: RoleId | null;
  status: StageStatus;
  ok: boolean;
  escalated: boolean;
  attempts: number;
  durationMs: number;
  /** 阶段产出的结构化 JSON，无法解析时为 null */
  output: unknown;
  error: string | null;
  startedAt: number | null;
  finishedAt: number | null;
}

export interface WorkflowRun {
  id: string;
  projectName: string;
  requirement: string;
  /** 用户随需求附带的文件、图片或网页；没有附件时为空数组 */
  attachments: RunAttachment[];
  status: RunStatus;
  currentStage: StageId;
  /** 运行时由 AI 程度推导并固化：mock 使用内置数据（OFF），real 调用真实模型（LOW 及以上） */
  mode: "mock" | "real";
  createdAt: number;
  updatedAt: number;
  /** 归档时间；未归档为 null。归档不删除数据，只是从默认历史列表隐藏 */
  archivedAt: number | null;
  error: string | null;
  /** 等待用户确认的文件变更；非等待状态为 null */
  review: RunReview | null;
  /** 任务划分结果；TRIAGE 完成前为 null */
  plan: RunPlan | null;
  /** 等待用户回答的问题；没有提问时为空数组 */
  questions: RunQuestion[];
  /** 已经确认写入工作区的文件（相对路径），后续角色在此基础上增量修改 */
  writtenFiles: string[];
}

export interface WorkflowRunDetail {
  run: WorkflowRun;
  stages: StageRecord[];
  /** 运行内的人机对话（补充说明、回答、AI 提问），按时间升序 */
  messages: RunMessage[];
}

/** 持久化的阶段动作日志，供界面回溯 */
export interface StageLogRecord {
  id: number;
  runId: string;
  stage: StageId;
  attempt: number;
  role: RoleId | null;
  level: "info" | "action" | "warn";
  message: string;
  createdAt: number;
}

export interface WorkflowStartInput {
  projectName: string;
  requirement: string;
  /** 首页输入区拖入/粘贴的附件；主进程会校验并把摘录写进提示词 */
  attachments?: WorkflowAttachmentInput[];
  /**
   * 测试/演示钩子：指定阶段前 N 次失败，用于验证升级机制。
   * 只对内置数据执行器生效，界面上已不再提供入口。
   */
  failStages?: { stage: StageId; times: number }[];
}

/** 阶段 token 流增量，供界面实时展示思考过程 */
export interface StageStreamEvent {
  type: "stage-stream";
  runId: string;
  stage: StageId;
  role: RoleId | null;
  attempt: number;
  text: string;
  reasoning: string;
}

/** 阶段执行过程中的动作与状态日志 */
export interface StageLogEvent {
  type: "stage-log";
  runId: string;
  stage: StageId;
  role: RoleId | null;
  attempt: number;
  level: "info" | "action" | "warn";
  message: string;
}

export interface RunUpdatedEvent {
  type: "run-updated";
  runId: string;
  run: WorkflowRun;
}

export interface StageUpdatedEvent {
  type: "stage-updated";
  runId: string;
  stage: StageRecord;
}

export interface RunFinishedEvent {
  type: "run-finished";
  runId: string;
  run: WorkflowRun;
}

/** 运行内新增了一条人机对话消息 */
export interface RunMessageEvent {
  type: "run-message";
  runId: string;
  message: RunMessage;
}

export type WorkflowEvent =
  | RunUpdatedEvent
  | StageUpdatedEvent
  | RunFinishedEvent
  | StageStreamEvent
  | StageLogEvent
  | RunMessageEvent;


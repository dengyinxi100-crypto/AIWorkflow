/**
 * 任务划分（TRIAGE）结果解析与归一化。
 *
 * 模型只负责「判断」，最终哪些阶段真的跳过由引擎按依赖规则决定：
 * 模型漏写某个阶段时默认执行，宁可多跑也不静默少做；
 * 只有模型明确说不需要、或前置产物不存在导致该阶段没有意义时才跳过。
 */

import type { RunPlan, RunPlanRole, RunPlanStage, RunProjectState, RunQuestion, StageId } from "./workflow";
import { STAGE_DEFINITION_MAP, STAGE_DEFINITIONS } from "./workflow";
import { ROLE_DEFINITION_MAP, isRoleId, type RoleId } from "./roles";

/** 允许任务划分官决定是否执行的阶段；INIT / TRIAGE / DONE 始终执行 */
export const PLANNABLE_STAGE_IDS = [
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
] as const satisfies readonly StageId[];

export const PLANNABLE_STAGE_ID_SET: ReadonlySet<StageId> = new Set(PLANNABLE_STAGE_IDS);

/** 任务划分按角色分配；dispatcher 只负责划分，manager 只负责兜底，不参与任务分配 */
export const TASK_ROLE_IDS = [
  "researcher",
  "product",
  "uiux",
  "architect",
  "backend",
  "frontend",
  "tester",
  "acceptance",
] as const satisfies readonly RoleId[];

/** 角色 → 他负责的阶段；任务划分按角色表态，引擎再映射成阶段取舍 */
export const ROLE_STAGES: Readonly<Record<RoleId, readonly StageId[]>> = {
  dispatcher: ["TRIAGE"],
  researcher: ["RESEARCH"],
  product: ["ANALYSIS"],
  uiux: ["UI_DESIGN"],
  architect: ["TASK_DIVISION", "INTEGRATION"],
  backend: ["DEV_BACKEND"],
  frontend: ["DEV_FRONTEND"],
  tester: ["TEST_PLAN", "TESTING"],
  acceptance: ["ACCEPTANCE"],
  manager: [],
};

export const SCOPE_LABELS: Readonly<Record<string, string>> = {
  fullstack: "全栈交付",
  frontend_only: "只做前端",
  backend_only: "只做后端",
  design_only: "只做设计",
  research_only: "只做调研",
  fix: "修缺陷",
  docs: "只出文档",
};

export const SCOPE_IDS = Object.keys(SCOPE_LABELS) as readonly string[];

/**
 * 范围对应的默认角色取舍：只对「模型没有明确表态」的角色生效。
 * 用于保证「只做调研」这类窄范围不会被缺省值拖成完整流程，
 * 同时验收（acceptance）始终保留：任何交付物都要有验收这一步。
 */
export const SCOPE_ROLE_DEFAULTS: Readonly<Record<string, Partial<Record<RoleId, boolean>>>> = {
  // 调研类需求默认保留产品经理：很多「调研 + 竞品」需要产品把结论收敛成可验收的交付物。
  // 只要调研本身时，任务划分官显式把 product 标为不需要即可。
  research_only: { uiux: false, architect: false, backend: false, frontend: false, tester: false },
  design_only: { researcher: false, architect: false, backend: false, frontend: false, tester: false },
  docs: { researcher: false, uiux: false, architect: false, backend: false, frontend: false, tester: false },
  frontend_only: { backend: false },
  backend_only: { frontend: false },
  fix: {},
  fullstack: {},
};

export function scopeLabel(scope: string): string {
  const key = scope.trim().toLowerCase();
  return SCOPE_LABELS[key] ?? (scope.trim() || "未声明");
}

export interface TriageQuestionDraft {
  question: string;
  options: string[];
  why: string;
}

export interface TriageRoleDraft {
  needed: boolean;
  reason: string;
  tasks: string[];
  dependsOn: RoleId[];
}

export interface TriageDraft {
  scope: string;
  summary: string;
  deliverables: string[];
  assumptions: string[];
  /** 模型明确表态的阶段；没有出现的阶段由引擎按默认值处理 */
  decisions: Map<StageId, { needed: boolean; reason: string }>;
  /** 按角色分配的任务（主口径） */
  roles: Map<RoleId, TriageRoleDraft>;
  projectState: RunProjectState;
  questions: TriageQuestionDraft[];
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function textOf(value: unknown, max = 2000): string {
  return typeof value === "string" ? value.trim().slice(0, max) : "";
}

function textList(value: unknown, max = 24, eachMax = 400): string[] {
  if (typeof value === "string") {
    const single = value.trim();
    return single ? [single.slice(0, eachMax)] : [];
  }
  if (!Array.isArray(value)) return [];
  const items: string[] = [];
  for (const item of value) {
    const text = textOf(item, eachMax);
    if (text) items.push(text);
    if (items.length >= max) break;
  }
  return items;
}

export const TASK_ROLE_ID_SET: ReadonlySet<RoleId> = new Set(TASK_ROLE_IDS);

function roleList(value: unknown): RoleId[] {
  if (!Array.isArray(value)) return [];
  const roles: RoleId[] = [];
  for (const item of value) {
    const role = textOf(item, 40).toLowerCase();
    if (!isRoleId(role) || !TASK_ROLE_ID_SET.has(role)) continue;
    if (!roles.includes(role)) roles.push(role);
    if (roles.length >= 8) break;
  }
  return roles;
}

function yesNo(value: unknown): boolean | null {
  if (typeof value === "boolean") return value;
  if (typeof value === "number") return value !== 0;
  if (typeof value === "string") {
    const text = value.trim().toLowerCase();
    if (["true", "yes", "y", "1", "needed", "需要", "是"].includes(text)) return true;
    if (["false", "no", "n", "0", "skip", "skipped", "不需要", "否", "跳过"].includes(text)) return false;
  }
  return null;
}

/**
 * 解析任务划分输出。
 * 兼容 `stages: [{id,needed,reason}]`、`stages: ["RESEARCH", ...]`（表示需要）
 * 与 `stages: {DEV_BACKEND: false}` 三种写法。
 */
export function parseTriageDraft(output: unknown): TriageDraft | null {
  const record = asRecord(output);
  if (!record) return null;

  const decisions = new Map<StageId, { needed: boolean; reason: string }>();
  const rawStages = record.stages;

  if (Array.isArray(rawStages)) {
    for (const item of rawStages) {
      if (typeof item === "string") {
        const id = item.trim().toUpperCase();
        if (PLANNABLE_STAGE_ID_SET.has(id as StageId)) {
          decisions.set(id as StageId, { needed: true, reason: "" });
        }
        continue;
      }
      const entry = asRecord(item);
      if (!entry) continue;
      const id = textOf(entry.id ?? entry.stage, 40).toUpperCase();
      if (!PLANNABLE_STAGE_ID_SET.has(id as StageId)) continue;
      const needed = yesNo(entry.needed ?? entry.need ?? entry.enabled);
      if (needed === null) continue;
      decisions.set(id as StageId, { needed, reason: textOf(entry.reason ?? entry.why, 400) });
    }
  } else {
    const map = asRecord(rawStages);
    if (map) {
      for (const [rawId, value] of Object.entries(map)) {
        const id = rawId.trim().toUpperCase();
        if (!PLANNABLE_STAGE_ID_SET.has(id as StageId)) continue;
        const needed = yesNo(value);
        if (needed === null) continue;
        decisions.set(id as StageId, { needed, reason: "" });
      }
    }
  }

  const questions: TriageQuestionDraft[] = [];
  if (Array.isArray(record.questions)) {
    for (const item of record.questions) {
      const entry = asRecord(item);
      if (!entry) {
        const single = textOf(item, 600);
        if (single) questions.push({ question: single, options: [], why: "" });
        continue;
      }
      const question = textOf(entry.question ?? entry.text ?? entry.q, 600);
      if (!question) continue;
      questions.push({
        question,
        options: textList(entry.options, 6, 120),
        why: textOf(entry.why ?? entry.reason, 400),
      });
      if (questions.length >= 3) break;
    }
  }

  // 按角色分配任务（主口径）；兼容数组与 {backend:{needed,tasks}} 两种写法
  const roles = new Map<RoleId, TriageRoleDraft>();
  const rawRoles = record.roles ?? record.role_tasks ?? record.roleTasks;
  const addRole = (roleId: string, value: unknown, defaultNeeded = true) => {
    const id = roleId.trim().toLowerCase();
    if (!isRoleId(id) || !TASK_ROLE_ID_SET.has(id)) return;
    const entry = asRecord(value);
    const needed = entry ? (yesNo(entry.needed ?? entry.need ?? entry.enabled) ?? defaultNeeded) : yesNo(value);
    if (needed === null) return;
    roles.set(id, {
      needed,
      reason: entry ? textOf(entry.reason ?? entry.why, 400) : "",
      tasks: entry ? textList(entry.tasks ?? entry.task ?? entry.work, 12, 300) : [],
      dependsOn: entry ? roleList(entry.dependsOn ?? entry.depends_on ?? entry.after) : [],
    });
  };
  if (Array.isArray(rawRoles)) {
    for (const item of rawRoles) {
      const entry = asRecord(item);
      if (!entry) continue;
      addRole(textOf(entry.role ?? entry.id ?? entry.name, 40), entry);
    }
  } else {
    const map = asRecord(rawRoles);
    if (map) {
      for (const [roleId, value] of Object.entries(map)) addRole(roleId, value, true);
    }
  }

  const stateRaw = asRecord(record.project_state ?? record.projectState ?? record.state);
  const projectState: RunProjectState = {
    existing: textList(stateRaw?.existing ?? stateRaw?.already ?? record.existing, 16, 300),
    missing: textList(stateRaw?.missing ?? stateRaw?.todo ?? record.missing, 16, 300),
  };

  const scope = textOf(record.scope ?? record.mode, 60);
  const summary = textOf(record.summary ?? record.conclusion, 1200);
  const deliverables = textList(record.deliverables, 20, 300);
  const assumptions = textList(record.assumptions, 12, 400);

  if (decisions.size === 0 && roles.size === 0 && !summary && !scope && questions.length === 0) return null;

  return { scope, summary, deliverables, assumptions, decisions, roles, projectState, questions };
}

/** 收集阶段依赖规则：前置产物不存在时，后续阶段没有意义 */
function applyDependencyRules(
  needed: Map<StageId, boolean>,
  explicit: ReadonlySet<StageId>,
  reason: Map<StageId, string>,
): void {
  const skip = (id: StageId, why: string) => {
    if (explicit.has(id)) return;
    if (!needed.get(id)) return;
    needed.set(id, false);
    reason.set(id, why);
  };

  const backend = needed.get("DEV_BACKEND") === true;
  const frontend = needed.get("DEV_FRONTEND") === true;
  const noCode = !backend && !frontend;

  // 集成只在确实需要合并前后端两份产物时才有意义
  if (!backend && !frontend) {
    skip("INTEGRATION", "没有前后端代码产物可合并");
  } else if (!backend) {
    skip("INTEGRATION", "没有后端产物需要合并");
  } else if (!frontend) {
    skip("INTEGRATION", "没有前端产物需要合并");
  }

  if (noCode) {
    if (!needed.get("TEST_PLAN")) skip("TESTING", "没有代码产物且没有测试计划，无从执行测试");
    skip("TASK_DIVISION", "没有开发任务需要拆解");
  }

  // 验收始终保留：调研报告、设计稿、文档同样是交付物，都要有验收这一步。
  // 只有模型明确说不需要验收时才会被跳过（由 explicit 决定）。
}

export interface NormalizedPlan {
  plan: RunPlan;
  /** 被跳过的阶段与原因 */
  skipped: { id: StageId; reason: string }[];
}

/**
 * 把模型判断归一化成可执行的计划。
 * 任务划分以「角色」为主口径：角色是否上场决定他负责的阶段是否执行；
 * 阶段级表态只作为兼容与精细覆盖。draft 为 null 时返回完整流程兜底。
 */
export function normalizePlan(draft: TriageDraft | null, options: { fallbackReason?: string } = {}): NormalizedPlan {
  const explicitStages = new Set<StageId>(draft?.decisions.keys() ?? []);
  const explicitRoles = new Set<RoleId>(draft?.roles.keys() ?? []);
  const needed = new Map<StageId, boolean>();
  const reasons = new Map<StageId, string>();

  // 默认全执行：模型没表态就宁可多跑
  for (const id of PLANNABLE_STAGE_IDS) needed.set(id, true);

  // 1) 阶段级表态（兼容旧格式 / 精细控制）
  for (const id of explicitStages) {
    const decision = draft?.decisions.get(id);
    if (!decision) continue;
    needed.set(id, decision.needed);
    if (decision.reason) reasons.set(id, decision.reason);
  }

  // 2) 角色级表态优先：角色不上场，他负责的阶段就不执行
  for (const role of TASK_ROLE_IDS) {
    if (!explicitRoles.has(role)) continue;
    const decision = draft?.roles.get(role);
    if (!decision) continue;
    for (const stageId of ROLE_STAGES[role]) {
      if (!PLANNABLE_STAGE_ID_SET.has(stageId)) continue;
      needed.set(stageId, decision.needed);
      if (decision.reason) reasons.set(stageId, decision.reason);
    }
  }

  // 3) 范围默认值：只补模型没表态的角色，避免窄范围被缺省值拖成完整流程
  const scopeKey = (draft?.scope ?? "").trim().toLowerCase();
  const scopeDefaults = SCOPE_ROLE_DEFAULTS[scopeKey] ?? {};
  for (const role of TASK_ROLE_IDS) {
    if (explicitRoles.has(role)) continue;
    const roleStages = ROLE_STAGES[role].filter((stageId) => PLANNABLE_STAGE_ID_SET.has(stageId));
    // 阶段被明确表态时，以阶段为准，不套范围默认值
    if (roleStages.some((stageId) => explicitStages.has(stageId))) continue;
    if (scopeDefaults[role] !== false) continue;
    for (const stageId of roleStages) {
      needed.set(stageId, false);
      if (!reasons.has(stageId)) {
        reasons.set(stageId, `${scopeLabel(scopeKey)}，该角色不需要上场`);
      }
    }
  }

  // 4) 只给了阶段表态时，反推角色是否上场
  const roles: RunPlanRole[] = TASK_ROLE_IDS.map((role) => {
    const decision = draft?.roles.get(role);
    const roleStages = ROLE_STAGES[role].filter((stageId) => PLANNABLE_STAGE_ID_SET.has(stageId));
    const neededForRole = decision
      ? decision.needed
      : roleStages.some((stageId) => needed.get(stageId) === true);
    const stageReason = roleStages.map((stageId) => reasons.get(stageId)).find((value) => Boolean(value)) ?? "";
    return {
      role,
      needed: neededForRole,
      reason: decision?.reason ?? (neededForRole ? "" : stageReason || "任务划分判断不需要该角色"),
      tasks: decision?.tasks ?? [],
      dependsOn: decision?.dependsOn ?? [],
    };
  });

  // 5) 依赖归一化：优先用角色依赖，其次用阶段依赖规则
  const roleExplicitStages = new Set<StageId>();
  for (const role of explicitRoles) {
    for (const stageId of ROLE_STAGES[role]) roleExplicitStages.add(stageId);
  }
  const explicit = new Set<StageId>([...explicitStages, ...roleExplicitStages]);
  applyDependencyRules(needed, explicit, reasons);

  const anyNeeded = PLANNABLE_STAGE_IDS.some((id) => needed.get(id) === true);
  if (!anyNeeded) {
    // 全部标 false 说明任务划分本身不成立，按完整流程兜底并说明原因
    for (const id of PLANNABLE_STAGE_IDS) {
      needed.set(id, true);
      reasons.set(id, "任务划分结果为空，按完整流程兜底");
    }
    for (const role of roles) {
      role.needed = true;
      role.reason = role.reason || "任务划分结果为空，按完整流程兜底";
    }
  }

  // 用最终阶段结果回填角色是否上场（依赖规则可能跳过某个角色负责的全部阶段）
  for (const role of roles) {
    const roleStages = ROLE_STAGES[role.role].filter((stageId) => PLANNABLE_STAGE_ID_SET.has(stageId));
    if (roleStages.length > 0) role.needed = roleStages.some((stageId) => needed.get(stageId) === true);
  }

  const stages: RunPlanStage[] = PLANNABLE_STAGE_IDS.map((id) => ({
    id,
    needed: needed.get(id) === true,
    reason: reasons.get(id) ?? "",
  }));
  const skipped = stages
    .filter((stage) => !stage.needed)
    .map((stage) => ({ id: stage.id, reason: stage.reason || "任务划分官判断不需要" }));

  const source = draft ? "triage" : "fallback";
  return {
    plan: {
      scope: draft?.scope ?? "fullstack",
      summary:
        draft?.summary ||
        options.fallbackReason ||
        (skipped.length > 0
          ? `跳过 ${skipped.map((item) => STAGE_DEFINITION_MAP[item.id].name).join("、")}`
          : "按完整流程执行全部阶段"),
      deliverables: draft?.deliverables ?? [],
      assumptions: draft?.assumptions ?? [],
      roles,
      stages,
      skipped,
      projectState: draft?.projectState ?? { existing: [], missing: [] },
      source,
      createdAt: Date.now(),
    },
    skipped,
  };
}

/** 计划里某个阶段是否需要执行；没有计划时视为需要 */
export function planNeedsStage(plan: RunPlan | null, stage: StageId): boolean {
  if (!plan) return true;
  const entry = plan.stages.find((item) => item.id === stage);
  return entry ? entry.needed : true;
}

/** 阶段列表里被跳过的项，供进度条与摘要使用 */
export function planSkippedStages(plan: RunPlan | null): { id: StageId; reason: string }[] {
  if (!plan) return [];
  return plan.stages.filter((stage) => !stage.needed).map((stage) => ({
    id: stage.id,
    reason: stage.reason || "任务划分官判断不需要",
  }));
}

export function toRunQuestions(
  drafts: readonly TriageQuestionDraft[],
  stage: StageId,
  now = Date.now(),
): RunQuestion[] {
  return drafts.map((draft, index) => ({
    id: `q${index + 1}`,
    stage,
    question: draft.question,
    options: draft.options,
    why: draft.why,
    createdAt: now,
  }));
}

/** 计划的一句话摘要，用于阶段日志和界面 */
export function describePlan(plan: RunPlan): string {
  const scope = scopeLabel(plan.scope);
  if (plan.skipped.length === 0) return `${scope}：全部 ${PLANNABLE_STAGE_IDS.length} 个可选阶段都执行`;
  return `${scope}：跳过 ${plan.skipped
    .map((item) => `${STAGE_DEFINITION_MAP[item.id].name}（${item.reason}）`)
    .join("、")}`;
}

/** 所有可选阶段的名称，便于提示词里要求模型只使用这些 ID */
export function planStageCatalog(): string {
  return PLANNABLE_STAGE_IDS.map((id) => `${id}=${STAGE_DEFINITION_MAP[id].name}`).join("、");
}

/** 完整阶段的顺序说明，供提示词描述依赖 */
export function stageOrderLine(): string {
  return STAGE_DEFINITIONS.filter((definition) => definition.role !== null)
    .map((definition) => definition.name)
    .join(" → ");
}

/** 取某个角色在本次计划里的任务分配 */
export function planRoleEntry(plan: RunPlan | null, role: RoleId): RunPlanRole | null {
  if (!plan) return null;
  return plan.roles.find((item) => item.role === role) ?? null;
}

/** 角色任务的一句话摘要，用于阶段日志与提示词 */
export function describeRoleTasks(plan: RunPlan | null, role: RoleId): string {
  const entry = planRoleEntry(plan, role);
  if (!entry) return "";
  if (!entry.needed) return "本次不需要该角色上场";
  if (entry.tasks.length === 0) return "任务划分官没有给出细分任务，按阶段契约执行";
  return entry.tasks.join("；");
}

/** 上场角色与各自任务，写进任务划分日志，便于用户核对 */
export function describeRolePlan(plan: RunPlan): string {
  const active = plan.roles.filter((role) => role.needed);
  const inactive = plan.roles.filter((role) => !role.needed);
  const activeText = active
    .map((role) => `${ROLE_NAME(role.role)}${role.tasks.length > 0 ? `（${role.tasks.length} 项任务）` : ""}`)
    .join("、");
  const inactiveText = inactive.map((role) => `${ROLE_NAME(role.role)}（${role.reason || "不需要"}）`).join("、");
  return `上场角色：${activeText || "无"}${inactive.length > 0 ? `；不上场：${inactiveText}` : ""}`;
}

function ROLE_NAME(role: RoleId): string {
  return ROLE_DEFINITION_MAP[role]?.name ?? role;
}



/**
 * Step 6：把各阶段的 unknown 产出规整成界面可直接渲染的视图模型。
 *
 * 真实模型输出不保证严格符合契约（字段可能缺失、可能是字符串而非数组、
 * 可能多出额外字段），因此这里全部做容错解析，任何异常形状都退化为空值而不是抛错。
 */

import {
  parseTriageDraft,
  PLANNABLE_STAGE_IDS,
  PLANNABLE_STAGE_ID_SET,
  ROLE_STAGES,
  TASK_ROLE_IDS,
  scopeLabel,
} from "./plan";
import { ROLE_DEFINITION_MAP } from "./roles";
import type { StageId } from "./workflow";
import { STAGE_DEFINITION_MAP } from "./workflow";

export interface PlanStageView {
  id: string;
  name: string;
  needed: boolean;
  reason: string;
}

export interface PlanRoleView {
  role: string;
  name: string;
  needed: boolean;
  reason: string;
  tasks: string[];
}

export interface TriageView {
  scope: string;
  scopeText: string;
  summary: string;
  deliverables: string[];
  assumptions: string[];
  roles: PlanRoleView[];
  stages: PlanStageView[];
}

/** 任务划分结果：角色是主口径，阶段取舍由角色派生；模型没表态的角色按「上场」展示 */
export function toTriageView(output: unknown): TriageView {
  const draft = parseTriageDraft(output);
  const stageNeeded = new Map<string, boolean>();
  for (const id of PLANNABLE_STAGE_IDS) stageNeeded.set(id, true);

  // 阶段级表态
  for (const [id, decision] of draft?.decisions ?? []) stageNeeded.set(id, decision.needed);
  // 角色级表态优先
  for (const [role, decision] of draft?.roles ?? []) {
    for (const stageId of ROLE_STAGES[role] ?? []) {
      if (PLANNABLE_STAGE_ID_SET.has(stageId)) stageNeeded.set(stageId, decision.needed);
    }
  }

  const roles: PlanRoleView[] = TASK_ROLE_IDS.map((role) => {
    const decision = draft?.roles.get(role);
    const stages = ROLE_STAGES[role] ?? [];
    const needed = decision
      ? decision.needed
      : stages.some((stageId) => stageNeeded.get(stageId) === true);
    return {
      role,
      name: ROLE_DEFINITION_MAP[role]?.name ?? role,
      needed,
      reason: decision?.reason ?? (needed ? "未单独说明，按上场处理" : "任务划分判断不需要"),
      tasks: decision?.tasks ?? [],
    };
  });

  const stages: PlanStageView[] = PLANNABLE_STAGE_IDS.map((id) => {
    const decision = draft?.decisions.get(id);
    const roleReason = [...(draft?.roles ?? [])]
      .filter(([role]) => (ROLE_STAGES[role] ?? []).includes(id))
      .map(([, entry]) => entry.reason)
      .find((value) => Boolean(value));
    return {
      id,
      name: STAGE_DEFINITION_MAP[id].name,
      needed: stageNeeded.get(id) === true,
      reason: decision?.reason ?? roleReason ?? (decision ? "" : "未单独说明，按需要执行"),
    };
  });

  const scope = draft?.scope ?? "";
  return {
    scope,
    scopeText: scope ? scopeLabel(scope) : "未声明",
    summary: draft?.summary ?? "",
    deliverables: draft?.deliverables ?? [],
    assumptions: draft?.assumptions ?? [],
    roles,
    stages,
  };
}


export interface EscalationView {
  from: string;
  reason: string;
  fix: string;
}

export interface CompetitorView {
  name: string;
  url: string;
  coreFeatures: string[];
  uiStyle: string;
  worthCopying: string[];
}

export interface ResearchView {
  keywords: string[];
  competitors: CompetitorView[];
  summary: string;
  /** 抓取到的正文摘录，按竞品名索引；模型未提供时为空 */
  excerpts: { name: string; url: string; text: string }[];
}

export interface UserStoryView {
  id: string;
  title: string;
  acceptance: string[];
}

export interface PrdView {
  summary: string;
  userStories: UserStoryView[];
}

export interface UiComponentView {
  name: string;
  props: { name: string; type: string }[];
}

export interface UiDesignView {
  layout: string;
  colorTheme: string;
  components: UiComponentView[];
}

export interface TaskView {
  id: string;
  type: string;
  desc: string;
  dependsOn: string[];
}

export interface ApiContractView {
  method: string;
  path: string;
  response: string;
}

export interface TaskDivisionView {
  tasks: TaskView[];
  apiContract: ApiContractView[];
}

export interface CodeFileView {
  path: string;
  content: string;
  lines: number;
}

export interface CodeView {
  files: CodeFileView[];
  blockers: string[];
  buildCommand: string;
}

export interface IntegrationView {
  merged: string[];
  conflicts: string[];
  notes: string;
}

export interface TestCaseView {
  id: string;
  title: string;
  expect: string;
  result: string;
}

export interface LocalCommandView {
  tool: string;
  cmd: string;
}

export interface TestView {
  cases: TestCaseView[];
  verdict: string;
  localCommands: LocalCommandView[];
}

export interface ChecklistItemView {
  item: string;
  pass: boolean | null;
}

export interface AcceptanceView {
  score: number | null;
  checklist: ChecklistItemView[];
  verdict: string;
}

export interface EngineStageView {
  summary: string;
  deliverables: string[];
  fields: { label: string; value: string }[];
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function asText(value: unknown): string {
  if (typeof value === "string") return value.trim();
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  if (typeof value === "boolean") return value ? "是" : "否";
  return "";
}

function asTextList(value: unknown): string[] {
  if (typeof value === "string") {
    const trimmed = value.trim();
    return trimmed ? [trimmed] : [];
  }
  if (!Array.isArray(value)) return [];
  const items: string[] = [];
  for (const item of value) {
    const text = asText(item);
    if (text) items.push(text);
  }
  return items;
}

function asRecordList(value: unknown): Record<string, unknown>[] {
  if (!Array.isArray(value)) return [];
  const items: Record<string, unknown>[] = [];
  for (const item of value) {
    const record = asRecord(item);
    if (record) items.push(record);
  }
  return items;
}

function pick(record: Record<string, unknown>, ...keys: string[]): unknown {
  for (const key of keys) {
    if (record[key] !== undefined && record[key] !== null) return record[key];
  }
  return undefined;
}

/** 升级信息：manager 接管时由执行器补齐 */
export function toEscalationView(output: unknown): EscalationView | null {
  const record = asRecord(output);
  const escalation = asRecord(record?._escalation);
  if (!escalation) return null;
  const view: EscalationView = {
    from: asText(escalation.from),
    reason: asText(escalation.reason),
    fix: asText(escalation.fix),
  };
  return view.from || view.reason || view.fix ? view : null;
}

export function toResearchView(output: unknown): ResearchView {
  const record = asRecord(output) ?? {};
  const competitors = asRecordList(record.competitor_analysis).map((item) => ({
    name: asText(pick(item, "name", "competitor", "title")) || "未命名竞品",
    url: asText(pick(item, "url", "link", "website")),
    coreFeatures: asTextList(pick(item, "core_features", "features", "coreFeatures")),
    uiStyle: asText(pick(item, "ui_style", "style", "uiStyle")),
    worthCopying: asTextList(pick(item, "worth_copying", "worthCopying", "highlights")),
  }));

  const excerpts = asRecordList(pick(record, "excerpts", "page_excerpts", "fetched_pages"))
    .map((item) => ({
      name: asText(pick(item, "name", "competitor", "title")),
      url: asText(pick(item, "url", "link")),
      text: asText(pick(item, "text", "excerpt", "content")),
    }))
    .filter((item) => item.text.length > 0);

  return {
    keywords: asTextList(record.keywords),
    competitors,
    summary: asText(record.summary),
    excerpts,
  };
}

export function toPrdView(output: unknown): PrdView {
  const record = asRecord(output) ?? {};
  return {
    summary: asText(record.summary),
    userStories: asRecordList(pick(record, "userStories", "user_stories", "stories")).map((item, index) => ({
      id: asText(item.id) || `US${index + 1}`,
      title: asText(pick(item, "title", "name")) || "未命名用户故事",
      acceptance: asTextList(pick(item, "acceptance", "acceptanceCriteria", "criteria")),
    })),
  };
}

export function toUiDesignView(output: unknown): UiDesignView {
  const record = asRecord(output) ?? {};
  return {
    layout: asText(record.layout),
    colorTheme: asText(pick(record, "colorTheme", "color_theme", "theme")),
    components: asRecordList(record.components).map((item, index) => {
      const props = asRecord(item.props);
      return {
        name: asText(pick(item, "name", "component")) || `组件 ${index + 1}`,
        props: props
          ? Object.entries(props).map(([name, type]) => ({ name, type: asText(type) || "unknown" }))
          : [],
      };
    }),
  };
}

export function toTaskDivisionView(output: unknown): TaskDivisionView {
  const record = asRecord(output) ?? {};
  return {
    tasks: asRecordList(record.tasks).map((item, index) => ({
      id: asText(item.id) || `T${index + 1}`,
      type: asText(pick(item, "type", "kind")) || "未分类",
      desc: asText(pick(item, "desc", "description", "title")),
      dependsOn: asTextList(pick(item, "dependsOn", "depends_on", "deps")),
    })),
    apiContract: asRecordList(pick(record, "apiContract", "api_contract", "apis")).map((item) => ({
      method: asText(item.method).toUpperCase() || "GET",
      path: asText(pick(item, "path", "endpoint", "url")),
      response: asText(pick(item, "response", "returns", "schema")),
    })),
  };
}

export function toCodeView(output: unknown): CodeView {
  const record = asRecord(output) ?? {};
  return {
    files: asRecordList(record.files).map((item, index) => {
      const content = asText(pick(item, "content", "code", "body"));
      return {
        path: asText(pick(item, "path", "file", "name")) || `未命名文件 ${index + 1}`,
        content,
        lines: content ? content.split("\n").length : 0,
      };
    }),
    blockers: asTextList(record.blockers),
    buildCommand: asText(pick(record, "androidBuildCommand", "buildCommand", "build_command")),
  };
}

export function toIntegrationView(output: unknown): IntegrationView {
  const record = asRecord(output) ?? {};
  return {
    merged: asTextList(record.merged),
    conflicts: asTextList(record.conflicts),
    notes: asText(record.notes),
  };
}

export function toTestView(output: unknown): TestView {
  const record = asRecord(output) ?? {};
  return {
    cases: asRecordList(record.cases).map((item, index) => ({
      id: asText(item.id) || `TC${index + 1}`,
      title: asText(pick(item, "title", "name", "desc")),
      expect: asText(pick(item, "expect", "expected")),
      result: asText(item.result).toUpperCase(),
    })),
    verdict: asText(record.verdict).toUpperCase(),
    localCommands: asRecordList(pick(record, "localCommands", "local_commands", "commands")).map((item) => ({
      tool: asText(item.tool),
      cmd: asText(pick(item, "cmd", "command")),
    })),
  };
}

export function toAcceptanceView(output: unknown): AcceptanceView {
  const record = asRecord(output) ?? {};
  const rawScore = record.score;
  const score =
    typeof rawScore === "number" && Number.isFinite(rawScore)
      ? rawScore
      : typeof rawScore === "string" && rawScore.trim() !== "" && Number.isFinite(Number(rawScore))
        ? Number(rawScore)
        : null;

  return {
    score,
    checklist: asRecordList(record.checklist).map((item) => {
      const raw = item.pass;
      return {
        item: asText(pick(item, "item", "title", "name")),
        pass: typeof raw === "boolean" ? raw : null,
      };
    }),
    verdict: asText(record.verdict).toUpperCase(),
  };
}

const ENGINE_FIELD_LABELS: Record<string, string> = {
  projectName: "项目名称",
  requirement: "需求描述",
  plan: "执行计划",
  mode: "执行方式",
  stage: "阶段",
  role: "执行角色",
  escalated: "是否升级",
  mock: "内置数据",
};

export function toEngineStageView(output: unknown): EngineStageView {
  const record = asRecord(output) ?? {};
  const fields = Object.entries(record)
    .filter(([key]) => key !== "summary" && key !== "deliverables")
    .map(([key, value]) => ({ label: ENGINE_FIELD_LABELS[key] ?? key, value: asText(value) }))
    .filter((field) => field.value.length > 0);

  return {
    summary: asText(record.summary),
    deliverables: asTextList(record.deliverables),
    fields,
  };
}

/** 阶段是否已有可展示的产出 */
export function hasStageOutput(output: unknown): boolean {
  if (output === null || output === undefined) return false;
  if (typeof output === "string") return output.trim().length > 0;
  const record = asRecord(output);
  if (!record) return Array.isArray(output) ? output.length > 0 : false;
  return Object.keys(record).length > 0;
}

/** 报告栏 Tab：把 13 个阶段归并成 8 个视图 */
export const REPORT_TABS = [
  { id: "plan", label: "任务划分", stages: ["TRIAGE"] },
  { id: "research", label: "调研报告", stages: ["RESEARCH"] },
  { id: "prd", label: "PRD", stages: ["ANALYSIS"] },
  { id: "ui", label: "UI 设计", stages: ["UI_DESIGN"] },
  { id: "tasks", label: "任务拆解", stages: ["TASK_DIVISION"] },
  { id: "code", label: "代码产物", stages: ["DEV_BACKEND", "DEV_FRONTEND", "INTEGRATION"] },
  { id: "test", label: "测试", stages: ["TEST_PLAN", "TESTING"] },
  { id: "accept", label: "验收", stages: ["ACCEPTANCE"] },
] as const satisfies readonly { id: string; label: string; stages: readonly StageId[] }[];

export type ReportTabId = (typeof REPORT_TABS)[number]["id"];

export function tabForStage(stage: StageId): ReportTabId | null {
  for (const tab of REPORT_TABS) {
    if ((tab.stages as readonly StageId[]).includes(stage)) return tab.id;
  }
  return null;
}

export function tabById(id: ReportTabId): (typeof REPORT_TABS)[number] {
  const found = REPORT_TABS.find((tab) => tab.id === id);
  return found ?? REPORT_TABS[0];
}

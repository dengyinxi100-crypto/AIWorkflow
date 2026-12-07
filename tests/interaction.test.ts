import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";
import { ActionInterceptor } from "../src/main/action-interceptor";
import { ApprovalHub } from "../src/main/approval-hub";
import { AppDatabase } from "../src/main/database";
import { LlmStageExecutor } from "../src/main/llm-stage-executor";
import type { StageContext, StageExecutor, StageResult } from "../src/main/stage-executor";
import { WorkflowEngine } from "../src/main/workflow-engine";
import { parseAgentActions, parseAskUser } from "../src/shared/actions";
import { parseJsonLoose, repairJsonValues } from "../src/shared/json-repair";
import { normalizePlan, parseTriageDraft, scopeLabel } from "../src/shared/plan";
import { toTriageView } from "../src/shared/stage-view";
import { buildStageSystemPrompt, buildStageUserPrompt } from "../src/shared/prompts";
import { ROLE_DEFINITION_MAP } from "../src/shared/roles";
import type { ApiEndpointInput, SearchResult } from "../src/shared/types";
import { validateApiEndpointInput, validateWorkflowStartInput } from "../src/shared/validation";
import { STAGE_DEFINITION_MAP, type RunMessage } from "../src/shared/workflow";

class TestCipher {
  async isEncryptionAvailable(): Promise<boolean> {
    return true;
  }

  async encrypt(plainText: string): Promise<Buffer> {
    return Buffer.from(`encrypted:${plainText}`, "utf8");
  }

  async decrypt(encrypted: Buffer): Promise<string> {
    return encrypted.toString("utf8").replace(/^encrypted:/, "");
  }
}

const databases: AppDatabase[] = [];

function createDatabase(): AppDatabase {
  const database = new AppDatabase(":memory:", new TestCipher());
  // 大多数用例验证的是自动推进；每步确认的用例会显式打开
  database.setStepReviewEnabled(false);
  databases.push(database);
  return database;
}

function endpoint(overrides: Partial<ApiEndpointInput> = {}): ApiEndpointInput {
  return validateApiEndpointInput({
    provider: "openai",
    baseUrl: "https://api.openai.com/v1",
    apiKey: "sk-test-secret",
    model: "gpt-4o-mini",
    supportsReasoning: false,
    enabled: true,
    ...overrides,
  });
}

/** 按脚本返回结果的执行器，用来在不起网络的情况下验证引擎行为 */
class ScriptedExecutor implements StageExecutor {
  readonly calls: { stage: string; attempt: number; messages: RunMessage[]; previous: string[] }[] = [];

  constructor(
    private readonly script: Partial<Record<string, (attempt: number) => StageResult>> = {},
  ) {}

  async execute(context: StageContext): Promise<StageResult> {
    this.calls.push({
      stage: context.stage.id,
      attempt: context.attempt,
      messages: context.messages ? [...context.messages] : [],
      previous: Object.keys(context.previous),
    });
    const handler = this.script[context.stage.id];
    if (handler) return handler(context.attempt);
    return { ok: true, output: { stage: context.stage.id, summary: `${context.stage.name}完成` } };
  }
}

async function waitFor(
  predicate: () => boolean,
  message: string,
  timeoutMs = 4000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`等待超时：${message}`);
}

afterEach(() => {
  while (databases.length > 0) databases.pop()?.close();
});

describe("JSON 修复（本地优先，避免整阶段兜底）", () => {
  it("带尾逗号与代码块围栏的输出能就地修复", () => {
    const text = '好的，结果如下：\n```json\n{"a": 1, "b": [1, 2,],}\n```\n以上。';
    const value = parseJsonLoose(text) as { a: number; b: number[] };
    assert.equal(value.a, 1);
    assert.deepEqual(value.b, [1, 2]);
  });

  it("单引号、未加引号的键与裸换行都能修复", () => {
    const text = "{a: 'hello', b: 'line1\nline2'}";
    const value = parseJsonLoose(text) as { a: string; b: string };
    assert.equal(value.a, "hello");
    assert.equal(value.b, "line1\nline2");
  });

  it("被 max_tokens 截断的输出补全括号后仍可用", () => {
    const text = '{"files": [{"path": "a.ts", "content": "const a = 1;';
    const value = parseJsonLoose(text) as { files: { path: string; content: string }[] };
    assert.equal(value.files[0]?.path, "a.ts");
  });

  it("中文引号与全角逗号只在结构位置转换，不破坏正文", () => {
    const text = '｛“summary”: “使用中文，保留标点”，｝';
    const value = parseJsonLoose(text) as { summary: string };
    assert.equal(value.summary, "使用中文，保留标点");
  });

  it("修复结果会记录实际应用的步骤，便于日志说明没有走兜底", () => {
    const results = repairJsonValues('{"a": 1,}');
    assert.equal(results.length, 1);
    assert.deepEqual(results[0]?.value, { a: 1 });
    assert.ok(results[0]?.repairs.includes("trailing-commas"));
  });

  it("动作标签在被包裹或轻微损坏时也能识别", () => {
    const actions = parseAgentActions('执行：{"action":"search","query":"AI 工作流",}');
    assert.equal(actions.length, 1);
    assert.deepEqual(actions[0], { action: "search", query: "AI 工作流" });
  });

  it("ask_user 能从带解释文字的输出中识别，并解析选项", () => {
    const text =
      '我需要确认一个范围：\n```json\n{"action":"ask_user","questions":[{"question":"需要后端吗？","options":["需要","不需要"],"why":"影响阶段范围"}]}\n```';
    const questions = parseAskUser(text);
    assert.equal(questions.length, 1);
    assert.equal(questions[0]?.question, "需要后端吗？");
    assert.deepEqual(questions[0]?.options, ["需要", "不需要"]);
    assert.equal(questions[0]?.why, "影响阶段范围");
  });
});

describe("任务划分与阶段取舍", () => {
  it("只做前端时后端、集成自动跳过，前端阶段保留", () => {
    const draft = parseTriageDraft({
      scope: "frontend_only",
      summary: "只交付前端页面",
      stages: [
        { id: "DEV_BACKEND", needed: false, reason: "用户只要前端页面" },
        { id: "RESEARCH", needed: false, reason: "无需联网调研" },
      ],
    });
    const { plan, skipped } = normalizePlan(draft);
    const skippedIds = skipped.map((item) => item.id);
    assert.ok(skippedIds.includes("DEV_BACKEND"));
    assert.ok(skippedIds.includes("INTEGRATION"), "只有前端产物时不需要集成");
    assert.ok(!skippedIds.includes("DEV_FRONTEND"));
    assert.equal(plan.scope, "frontend_only");
    assert.equal(plan.source, "triage");
    assert.equal(scopeLabel(plan.scope), "只做前端");
    const backend = plan.stages.find((stage) => stage.id === "DEV_BACKEND");
    assert.equal(backend?.needed, false);
    assert.equal(backend?.reason, "用户只要前端页面");
  });

  it("模型没表态的阶段默认执行，不会静默少做", () => {
    const draft = parseTriageDraft({
      scope: "backend_only",
      stages: [{ id: "DEV_FRONTEND", needed: false, reason: "只要接口" }],
    });
    const { plan } = normalizePlan(draft);
    assert.equal(plan.stages.find((stage) => stage.id === "RESEARCH")?.needed, true);
    assert.equal(plan.stages.find((stage) => stage.id === "DEV_BACKEND")?.needed, true);
  });

  it("全部阶段都标 false 时按完整流程兜底", () => {
    const draft = parseTriageDraft({
      scope: "docs",
      stages: [
        { id: "RESEARCH", needed: false },
        { id: "ANALYSIS", needed: false },
        { id: "UI_DESIGN", needed: false },
        { id: "TASK_DIVISION", needed: false },
        { id: "DEV_BACKEND", needed: false },
        { id: "DEV_FRONTEND", needed: false },
        { id: "TEST_PLAN", needed: false },
        { id: "INTEGRATION", needed: false },
        { id: "TESTING", needed: false },
        { id: "ACCEPTANCE", needed: false },
      ],
    });
    const { plan } = normalizePlan(draft);
    assert.ok(plan.stages.every((stage) => stage.needed));
    assert.equal(plan.skipped.length, 0);
  });

  it("三种 stages 写法都能解析", () => {
    assert.equal(parseTriageDraft({ stages: ["RESEARCH"] })?.decisions.get("RESEARCH")?.needed, true);
    assert.equal(parseTriageDraft({ stages: { DEV_BACKEND: false } })?.decisions.get("DEV_BACKEND")?.needed, false);
    assert.equal(
      parseTriageDraft({ stages: [{ id: "dev_frontend", needed: "no", reason: "只要接口" }] })?.decisions.get(
        "DEV_FRONTEND",
      )?.needed,
      false,
    );
  });

  it("任务划分报告按角色展示，阶段取舍由角色派生", () => {
    const view = toTriageView({
      scope: "frontend_only",
      roles: [
        { role: "frontend", needed: true, tasks: ["实现页面"] },
        { role: "backend", needed: false, reason: "只要前端" },
      ],
    });
    assert.equal(view.roles.length, 8);
    assert.equal(view.roles.find((role) => role.role === "frontend")?.tasks[0], "实现页面");
    assert.equal(view.roles.find((role) => role.role === "backend")?.needed, false);
    assert.equal(view.stages.find((stage) => stage.id === "DEV_BACKEND")?.needed, false);
    assert.equal(view.stages.find((stage) => stage.id === "DEV_FRONTEND")?.needed, true);
  });

  it("任务划分的提问会被解析成待回答项", () => {
    const draft = parseTriageDraft({
      scope: "fullstack",
      questions: [{ question: "需要支持移动端吗？", options: ["需要", "不需要"], why: "影响前端范围" }],
    });
    assert.equal(draft?.questions.length, 1);
    assert.equal(draft?.questions[0]?.question, "需要支持移动端吗？");
  });

  it("任务划分按角色分配：角色不上场时他负责的阶段跳过", () => {
    const draft = parseTriageDraft({
      scope: "frontend_only",
      summary: "只交付前端页面",
      project_state: { existing: ["app/page.tsx"], missing: ["接口"] },
      roles: [
        { role: "product", needed: true, reason: "先收敛需求", tasks: ["写 PRD", "列验收条件"] },
        { role: "backend", needed: false, reason: "用户只要前端" },
        { role: "frontend", needed: true, tasks: ["实现页面"] },
      ],
    });
    const { plan } = normalizePlan(draft);
    assert.equal(plan.stages.find((stage) => stage.id === "DEV_BACKEND")?.needed, false);
    assert.equal(plan.stages.find((stage) => stage.id === "DEV_FRONTEND")?.needed, true);
    const product = plan.roles.find((role) => role.role === "product");
    assert.equal(product?.needed, true);
    assert.deepEqual(product?.tasks, ["写 PRD", "列验收条件"]);
    assert.equal(plan.roles.find((role) => role.role === "backend")?.needed, false);
    assert.deepEqual(plan.projectState.existing, ["app/page.tsx"]);
  });

  it("只给阶段表态时也能反推角色是否上场", () => {
    const draft = parseTriageDraft({
      scope: "backend_only",
      stages: [{ id: "DEV_FRONTEND", needed: false }],
    });
    const { plan } = normalizePlan(draft);
    assert.equal(plan.roles.find((role) => role.role === "frontend")?.needed, false);
    assert.equal(plan.roles.find((role) => role.role === "backend")?.needed, true);
    assert.equal(plan.roles.find((role) => role.role === "product")?.needed, true);
  });

  it("只有调研时直接到验收：其他角色按范围默认不上场", () => {
    const draft = parseTriageDraft({
      scope: "research_only",
      summary: "调研手机行业新品发布与竞品信息，输出报告后验收",
      roles: [
        { role: "researcher", needed: true, tasks: ["调研新品发布", "竞品信息对比"] },
        { role: "product", needed: false, reason: "只要调研报告，不做产品化" },
        { role: "acceptance", needed: true, tasks: ["验收调研报告"] },
      ],
    });
    const { plan } = normalizePlan(draft);
    assert.equal(plan.stages.find((stage) => stage.id === "RESEARCH")?.needed, true);
    assert.equal(plan.stages.find((stage) => stage.id === "ANALYSIS")?.needed, false);
    assert.equal(plan.stages.find((stage) => stage.id === "ACCEPTANCE")?.needed, true);
    for (const id of [
      "UI_DESIGN",
      "TASK_DIVISION",
      "DEV_BACKEND",
      "DEV_FRONTEND",
      "TEST_PLAN",
      "INTEGRATION",
      "TESTING",
    ]) {
      assert.equal(plan.stages.find((stage) => stage.id === id)?.needed, false, `${id} 应被跳过`);
    }
    assert.ok(plan.skipped.every((item) => item.id !== "ACCEPTANCE"), "验收不能被自动跳过");
    assert.equal(plan.roles.find((role) => role.role === "acceptance")?.needed, true);
  });

  it("调研 + 产品 → 验收：产品默认保留，设计与开发不参与", () => {
    const draft = parseTriageDraft({
      scope: "research_only",
      summary: "调研手机行业新品发布和竞品信息，产品汇总后直接验收",
      roles: [
        { role: "researcher", needed: true },
        { role: "acceptance", needed: true },
      ],
    });
    const { plan } = normalizePlan(draft);
    assert.equal(plan.stages.find((stage) => stage.id === "RESEARCH")?.needed, true);
    assert.equal(plan.stages.find((stage) => stage.id === "ANALYSIS")?.needed, true);
    assert.equal(plan.stages.find((stage) => stage.id === "ACCEPTANCE")?.needed, true);
    assert.equal(plan.stages.find((stage) => stage.id === "DEV_BACKEND")?.needed, false);
    assert.equal(plan.stages.find((stage) => stage.id === "DEV_FRONTEND")?.needed, false);
  });

  it("范围默认值只补没表态的角色，模型明确要的不会被覆盖", () => {
    const draft = parseTriageDraft({
      scope: "research_only",
      // 模型没提 product，但明确要了 ANALYSIS；以阶段表态为准
      stages: [{ id: "ANALYSIS", needed: true, reason: "需要把调研收敛成结论" }],
    });
    const { plan } = normalizePlan(draft);
    assert.equal(plan.stages.find((stage) => stage.id === "ANALYSIS")?.needed, true);
    assert.equal(plan.stages.find((stage) => stage.id === "DEV_BACKEND")?.needed, false);
    assert.equal(plan.stages.find((stage) => stage.id === "ACCEPTANCE")?.needed, true);
  });
});

describe("提示词中的上下游位置与范围", () => {
  it("提示词写明当前阶段的上游、下游与职责边界", () => {
    const prompt = buildStageSystemPrompt({
      role: "product",
      roleName: ROLE_DEFINITION_MAP.product.name,
      roleDuty: ROLE_DEFINITION_MAP.product.duty,
      stage: STAGE_DEFINITION_MAP.ANALYSIS,
      escalated: false,
      tools: [],
      searchEnabled: false,
      searchProvider: "tavily",
    });
    assert.ok(prompt.includes("【你在工作流中的位置】"));
    assert.match(prompt, /上游（已完成，是你的输入/);
    assert.match(prompt, /市场调研（市场调研员）/);
    assert.match(prompt, /下游（会直接使用你的产出）/);
    assert.match(prompt, /UI 设计（设计师）/);
    assert.match(prompt, /职责边界/);
  });

  it("任务划分结果会写进每个角色的提示词", () => {
    const plan = normalizePlan(
      parseTriageDraft({
        scope: "frontend_only",
        summary: "只做前端页面",
        stages: [{ id: "DEV_BACKEND", needed: false, reason: "用户只要前端" }],
      }),
    ).plan;
    const prompt = buildStageSystemPrompt({
      role: "frontend",
      roleName: ROLE_DEFINITION_MAP.frontend.name,
      roleDuty: ROLE_DEFINITION_MAP.frontend.duty,
      stage: STAGE_DEFINITION_MAP.DEV_FRONTEND,
      escalated: false,
      tools: [],
      searchEnabled: false,
      searchProvider: "tavily",
      plan,
    });
    assert.match(prompt, /本次执行范围/);
    assert.match(prompt, /只做前端/);
    assert.match(prompt, /以下阶段本次不执行/);
    assert.match(prompt, /后端开发/);
  });

  it("角色任务与工程现状会写进提示词，修订时带上一版产出", () => {
    const plan = normalizePlan(
      parseTriageDraft({
        scope: "frontend_only",
        summary: "只做前端页面",
        project_state: { existing: ["app/page.tsx"], missing: ["接口"] },
        roles: [
          { role: "frontend", needed: true, tasks: ["实现待办列表", "补空态与错误态"] },
          { role: "backend", needed: false, reason: "只要前端" },
        ],
      }),
    ).plan;

    const system = buildStageSystemPrompt({
      role: "frontend",
      roleName: ROLE_DEFINITION_MAP.frontend.name,
      roleDuty: ROLE_DEFINITION_MAP.frontend.duty,
      stage: STAGE_DEFINITION_MAP.DEV_FRONTEND,
      escalated: false,
      tools: [],
      searchEnabled: false,
      searchProvider: "tavily",
      plan,
    });
    assert.match(system, /你的角色任务/);
    assert.match(system, /实现待办列表/);
    assert.match(system, /补空态与错误态/);

    const user = buildStageUserPrompt({
      projectName: "待办",
      requirement: "做一个待办页面",
      stage: STAGE_DEFINITION_MAP.DEV_FRONTEND,
      previous: {},
      previousLabels: {},
      workspace: { path: "E:\\proj", tree: "app/\n  page.tsx" },
      writtenFiles: ["app/page.tsx"],
      plan,
      revisionOutput: { files: [{ path: "app/page.tsx", content: "旧内容" }] },
      feedback: "空态也要处理",
    });
    assert.match(user, /当前工程现状/);
    assert.match(user, /本次运行已经写入工作区的文件/);
    assert.match(user, /app\/page\.tsx/);
    assert.match(user, /任务划分时已确认存在/);
    assert.match(user, /本次是修订/);
    assert.match(user, /空态也要处理/);
    assert.match(user, /旧内容/);
  });

  it("用户补充说明与回答会进入用户提示词", () => {
    const messages: RunMessage[] = [
      { id: "m1", runId: "r1", role: "user", kind: "guidance", content: "只要移动端，不要桌面端", stage: null, createdAt: 1 },
      { id: "m2", runId: "r1", role: "ai", kind: "question", content: "需要后端吗？", stage: "TRIAGE", createdAt: 2 },
      { id: "m3", runId: "r1", role: "user", kind: "answer", content: "不需要后端", stage: "TRIAGE", createdAt: 3 },
    ];
    const prompt = buildStageUserPrompt({
      projectName: "移动端",
      requirement: "做一个移动端页面",
      stage: STAGE_DEFINITION_MAP.DEV_FRONTEND,
      previous: {},
      previousLabels: {},
      messages,
    });
    assert.match(prompt, /用户补充与问答/);
    assert.match(prompt, /只要移动端，不要桌面端/);
    assert.match(prompt, /不需要后端/);
    assert.match(prompt, /优先级更高/);
  });
});

describe("引擎：任务划分跳过阶段", () => {
  async function prepare(bindDispatcher = true): Promise<{ database: AppDatabase; engine: WorkflowEngine; executor: ScriptedExecutor }> {
    const database = createDatabase();
    const manager = await database.saveEndpoint(endpoint({ model: "manager-model", apiKey: "sk-manager" }));
    database.setRoleBinding("manager", manager.id);
    if (bindDispatcher) {
      const dispatcher = await database.saveEndpoint(
        endpoint({ model: "dispatcher-model", apiKey: "sk-dispatcher" }),
      );
      database.setRoleBinding("dispatcher", dispatcher.id);
    }
    const executor = new ScriptedExecutor({
      TRIAGE: () => ({
        ok: true,
        output: {
          scope: "frontend_only",
          summary: "只交付前端页面",
          stages: [{ id: "DEV_BACKEND", needed: false, reason: "用户只要前端" }],
        },
      }),
    });
    return { database, engine: new WorkflowEngine(database, () => executor), executor };
  }

  it("任务划分判定不需要的阶段会被跳过，运行正常完成", async () => {
    const { engine, executor } = await prepare();
    const started = await engine.start(
      validateWorkflowStartInput({ projectName: "前端页面", requirement: "只要一个前端页面" }),
    );
    const detail = await engine.waitForCompletion(started.run.id);

    assert.equal(detail.run.status, "completed");
    assert.equal(detail.stages.find((stage) => stage.stage === "DEV_BACKEND")?.status, "skipped");
    assert.equal(detail.stages.find((stage) => stage.stage === "INTEGRATION")?.status, "skipped");
    assert.equal(detail.stages.find((stage) => stage.stage === "DEV_FRONTEND")?.status, "succeeded");
    assert.ok(detail.run.plan?.skipped.some((item) => item.id === "DEV_BACKEND"));
    assert.equal(detail.run.plan?.scope, "frontend_only");
    assert.ok(executor.calls.every((call) => call.stage !== "DEV_BACKEND"), "被跳过的阶段不应调用模型");
  });

  it("续跑时已跳过的阶段不会被重新执行", async () => {
    const { engine, executor } = await prepare();
    const started = await engine.start(
      validateWorkflowStartInput({ projectName: "前端页面", requirement: "只要一个前端页面" }),
    );
    const detail = await engine.waitForCompletion(started.run.id);
    const callsBefore = executor.calls.length;
    // 已完成运行不能续跑，这里直接验证跳过状态与计划已固化
    assert.equal(detail.stages.find((stage) => stage.stage === "DEV_BACKEND")?.status, "skipped");
    await assert.rejects(engine.resume(started.run.id), /已完成/);
    assert.equal(executor.calls.length, callsBefore);
  });

  it("任务划分官未绑定（真实模式）时按完整流程执行，不触发 manager 兜底", async () => {
    const { database, engine } = await prepare(false);
    database.setAiLevel("low");
    const started = await engine.start(
      validateWorkflowStartInput({ projectName: "完整流程", requirement: "做一个完整应用" }),
    );
    const detail = await engine.waitForCompletion(started.run.id);

    assert.equal(detail.run.status, "completed");
    assert.equal(detail.stages.find((stage) => stage.stage === "TRIAGE")?.status, "skipped");
    assert.equal(detail.run.plan?.source, "fallback");
    assert.ok(detail.run.plan?.stages.every((stage) => stage.needed));
    assert.equal(detail.stages.find((stage) => stage.stage === "DEV_BACKEND")?.status, "succeeded");
  });

  it("调研 + 产品 → 验收：只跑定好的任务组，其余阶段直接跳过", async () => {
    const database = createDatabase();
    const manager = await database.saveEndpoint(endpoint({ model: "manager-model", apiKey: "sk-manager" }));
    database.setRoleBinding("manager", manager.id);
    const dispatcher = await database.saveEndpoint(
      endpoint({ model: "dispatcher-model", apiKey: "sk-dispatcher" }),
    );
    database.setRoleBinding("dispatcher", dispatcher.id);
    database.setAiLevel("low");
    database.setStepReviewEnabled(false);

    const executor = new ScriptedExecutor({
      TRIAGE: () => ({
        ok: true,
        output: {
          scope: "research_only",
          summary: "调研手机行业新品发布和竞品信息，产品汇总后直接验收",
          roles: [
            { role: "researcher", needed: true, tasks: ["调研新品发布", "竞品信息对比"] },
            { role: "product", needed: true, tasks: ["把调研收敛成结论与建议"] },
            { role: "acceptance", needed: true, tasks: ["验收调研与结论"] },
          ],
        },
      }),
    });
    const engine = new WorkflowEngine(database, () => executor);
    const started = await engine.start(
      validateWorkflowStartInput({ projectName: "手机调研", requirement: "调研手机行业新品发布和竞品信息" }),
    );
    const detail = await engine.waitForCompletion(started.run.id);

    assert.equal(detail.run.status, "completed");
    const runs = executor.calls.map((call) => call.stage);
    assert.deepEqual(runs, ["INIT", "TRIAGE", "RESEARCH", "ANALYSIS", "ACCEPTANCE", "DONE"]);
    for (const skipped of [
      "UI_DESIGN",
      "TASK_DIVISION",
      "DEV_BACKEND",
      "DEV_FRONTEND",
      "TEST_PLAN",
      "INTEGRATION",
      "TESTING",
    ]) {
      assert.equal(detail.stages.find((stage) => stage.stage === skipped)?.status, "skipped", `${skipped} 应被跳过`);
      assert.ok(!runs.includes(skipped), `${skipped} 不应调用模型`);
    }
    // 验收能看到调研与产品产出
    const acceptanceCall = executor.calls.find((call) => call.stage === "ACCEPTANCE");
    assert.ok(acceptanceCall?.previous.includes("RESEARCH"), "验收阶段没有拿到调研产出");
    assert.ok(acceptanceCall?.previous.includes("ANALYSIS"), "验收阶段没有拿到产品产出");
    console.log(`RESEARCH_TO_ACCEPTANCE_OK stages=${runs.join(",")}`);
  });
});

describe("引擎：暂停、补充与 AI 提问", () => {
  it("暂停后补充说明可以继续，不重新开始", async () => {
    const database = createDatabase();
    const manager = await database.saveEndpoint(endpoint({ model: "manager-model", apiKey: "sk-manager" }));
    database.setRoleBinding("manager", manager.id);

    let hung = false;
    const executor: StageExecutor = {
      async execute(context) {
        if (context.stage.id === "TRIAGE" && !hung) {
          hung = true;
          await new Promise<void>((resolve) => {
            if (context.signal?.aborted) resolve();
            else context.signal?.addEventListener("abort", () => resolve(), { once: true });
          });
          return { ok: false, error: "模型请求已中断" };
        }
        return { ok: true, output: { stage: context.stage.id, summary: "done" } };
      },
    };
    const engine = new WorkflowEngine(database, () => executor);

    const started = await engine.start(
      validateWorkflowStartInput({ projectName: "暂停验证", requirement: "先做一版" }),
    );
    await waitFor(
      () => engine.getRun(started.run.id).stages.find((stage) => stage.stage === "TRIAGE")?.status === "running",
      "TRIAGE 进入执行",
    );

    const paused = await engine.pause(started.run.id);
    assert.equal(paused.run.status, "paused");
    await waitFor(
      () => engine.getRun(started.run.id).stages.find((stage) => stage.stage === "TRIAGE")?.status === "pending",
      "暂停后阶段回到待执行",
    );

    const continued = await engine.sendMessage(started.run.id, "补充：只需要前端页面");
    assert.equal(continued.run.status, "running");
    assert.equal(continued.messages.length, 1);
    assert.equal(continued.messages[0]?.kind, "guidance");
    assert.equal(continued.messages[0]?.content, "补充：只需要前端页面");

    const detail = await engine.waitForCompletion(started.run.id);
    assert.equal(detail.run.status, "completed");
    // 已完成阶段没有重跑：INIT 只成功一次
    assert.equal(detail.stages.find((stage) => stage.stage === "INIT")?.attempts, 1);
  });

  it("模型提问时运行进入等待回答，回答后带着答案继续", async () => {
    const database = createDatabase();
    const manager = await database.saveEndpoint(endpoint({ model: "manager-model", apiKey: "sk-manager" }));
    database.setRoleBinding("manager", manager.id);

    let asked = false;
    const executor = new ScriptedExecutor({
      TRIAGE: () => {
        if (!asked) {
          asked = true;
          return {
            ok: false,
            needsInput: true,
            questions: [{ question: "需要后端吗？", options: ["需要", "不需要"], why: "决定阶段范围" }],
          };
        }
        return { ok: true, output: { scope: "fullstack", summary: "按全栈执行" } };
      },
    });
    const engine = new WorkflowEngine(database, () => executor);

    const started = await engine.start(
      validateWorkflowStartInput({ projectName: "提问验证", requirement: "做一个应用" }),
    );
    const waiting = await engine.waitForCompletion(started.run.id);
    assert.equal(waiting.run.status, "awaiting_input");
    assert.equal(waiting.run.questions.length, 1);
    assert.equal(waiting.run.questions[0]?.question, "需要后端吗？");
    assert.equal(waiting.stages.find((stage) => stage.stage === "TRIAGE")?.status, "pending");
    // 提问不算失败，也不触发升级
    assert.equal(waiting.stages.find((stage) => stage.stage === "TRIAGE")?.attempts, 0);

    const answered = await engine.sendMessage(started.run.id, "不需要后端");
    assert.equal(answered.run.status, "running");
    assert.equal(answered.run.questions.length, 0);
    assert.equal(answered.messages.at(-1)?.kind, "answer");

    const detail = await engine.waitForCompletion(started.run.id);
    assert.equal(detail.run.status, "completed");
    const lastTriage = [...executor.calls].reverse().find((call) => call.stage === "TRIAGE");
    assert.ok(lastTriage?.messages.some((message) => message.content === "不需要后端"));
    assert.ok(lastTriage?.messages.some((message) => message.content === "需要后端吗？"));
  });

  it("等待回答时不允许直接续跑，必须回答或取消", async () => {
    const database = createDatabase();
    const manager = await database.saveEndpoint(endpoint({ model: "manager-model", apiKey: "sk-manager" }));
    database.setRoleBinding("manager", manager.id);
    const executor = new ScriptedExecutor({
      TRIAGE: () => ({
        ok: false,
        needsInput: true,
        questions: [{ question: "选哪个？", options: [], why: "" }],
      }),
    });
    const engine = new WorkflowEngine(database, () => executor);
    const started = await engine.start(
      validateWorkflowStartInput({ projectName: "等待回答", requirement: "做一个应用" }),
    );
    await engine.waitForCompletion(started.run.id);
    await assert.rejects(engine.resume(started.run.id), /等待你的回答/);

    const cancelled = engine.cancel(started.run.id);
    assert.equal(cancelled.run.status, "cancelled");
    assert.equal(cancelled.run.questions.length, 0);
  });
});

describe("真实执行器：修复与反问", () => {
  /** 构造一个 OpenAI 兼容的 SSE 响应 */
  function sseResponse(pieces: string[]): Response {
    const encoder = new TextEncoder();
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        for (const piece of pieces) {
          controller.enqueue(
            encoder.encode(`data: ${JSON.stringify({ choices: [{ delta: { content: piece } }] })}\n\n`),
          );
        }
        controller.enqueue(encoder.encode("data: [DONE]\n\n"));
        controller.close();
      },
    });
    return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
  }

  function reasoningOnlyResponse(): Response {
    const encoder = new TextEncoder();
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(
          encoder.encode(
            `data: ${JSON.stringify({
              choices: [{ delta: { reasoning_content: "先分析页面结构，再决定按钮状态……" }, finish_reason: null }],
            })}\n\n`,
          ),
        );
        controller.enqueue(
          encoder.encode(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "length" }] })}\n\n`),
        );
        controller.enqueue(encoder.encode("data: [DONE]\n\n"));
        controller.close();
      },
    });
    return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
  }

  function reasoningTextResponse(text: string): Response {
    const encoder = new TextEncoder();
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(
          encoder.encode(
            `data: ${JSON.stringify({
              choices: [{ delta: { reasoning_content: text }, finish_reason: null }],
            })}\n\n`,
          ),
        );
        controller.enqueue(encoder.encode("data: [DONE]\n\n"));
        controller.close();
      },
    });
    return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
  }

  async function prepare() {
    const database = createDatabase();
    database.setAiLevel("low");
    const saved = await database.saveEndpoint(endpoint({ model: "researcher-model", apiKey: "sk-researcher" }));
    database.setRoleBinding("researcher", saved.id);
    const approvals = new ApprovalHub();
    const interceptor = new ActionInterceptor(database, approvals, {
      searchDeps: {
        fetchImpl: fetch,
        crawler: async (): Promise<SearchResult[]> => [],
      },
    });
    const run = database.createRun("内容社区", "做一个类似小红书的 App", "real");
    return { database, interceptor, runId: run.run.id };
  }

  function context(overrides: Partial<StageContext> = {}): StageContext {
    return {
      run: {
        id: "run-1",
        projectName: "内容社区",
        requirement: "做一个类似小红书的 App",
        attachments: [],
        status: "running",
        currentStage: "RESEARCH",
        mode: "real",
        createdAt: 0,
        updatedAt: 0,
        error: null,
        review: null,
        plan: null,
        questions: [],
      },
      stage: STAGE_DEFINITION_MAP.RESEARCH,
      role: "researcher",
      attempt: 1,
      escalated: false,
      previous: {},
      messages: [],
      ...overrides,
    };
  }

  it("尾逗号等轻微损坏在本地修复，不触发重试或兜底调用", async () => {
    const { database, interceptor } = await prepare();
    let calls = 0;
    const executor = new LlmStageExecutor({
      database,
      interceptor,
      fetchImpl: async () => {
        calls += 1;
        return sseResponse(['```json\n{"keywords":["a"],"competitor_analysis":[],"summary":"结论",}\n```']);
      },
    });
    const result = await executor.execute(context());
    assert.equal(result.ok, true);
    assert.equal(calls, 1, "本地修复不应额外调用模型");
    const output = result.output as Record<string, unknown>;
    assert.equal((output._jsonRepair as { mode: string }).mode, "local");
    assert.deepEqual(output.keywords, ["a"]);
  });

  it("本地修不好时先做一次定向修复，不整阶段重跑", async () => {
    const { database, interceptor } = await prepare();
    const bodies: string[] = [];
    const executor = new LlmStageExecutor({
      database,
      interceptor,
      fetchImpl: async (_url, init) => {
        bodies.push(String(init?.body ?? ""));
        if (bodies.length === 1) return sseResponse(["这不是 JSON，只是一段解释。"]);
        return sseResponse(['{"keywords":["b"],"competitor_analysis":[],"summary":"修复后的结论"}']);
      },
    });
    const result = await executor.execute(context());
    assert.equal(result.ok, true);
    assert.equal(bodies.length, 2, "一次阶段调用 + 一次定向修复");
    assert.ok(bodies[1]?.includes("JSON 格式化器"));
    const output = result.output as Record<string, unknown>;
    assert.equal((output._jsonRepair as { mode: string }).mode, "model");
    assert.deepEqual(output.keywords, ["b"]);
  });

  it("需要工作区外访问时先暂停问用户", async () => {
    const { database, interceptor } = await prepare();
    const executor = new LlmStageExecutor({
      database,
      interceptor,
      fetchImpl: async () =>
        sseResponse([
          JSON.stringify({
            action: "request_access",
            kind: "workspace",
            reason: "需要读取外部数据",
            path: "D:\\\\data\\\\report.csv",
          }),
        ]),
    });
    const result = await executor.execute(context());
    assert.equal(result.ok, false);
    assert.equal(result.needsInput, true);
    assert.match(result.questions?.[0]?.question ?? "", /工作区外/);
  });

  it("模型反问时直接返回等待输入，不算阶段失败", async () => {
    const { database, interceptor } = await prepare();
    let calls = 0;
    const executor = new LlmStageExecutor({
      database,
      interceptor,
      fetchImpl: async () => {
        calls += 1;
        return sseResponse([
          '{"action":"ask_user","questions":[{"question":"要不要联网调研？","options":["要","不要"],"why":"决定是否用搜索"}]}',
        ]);
      },
    });
    const result = await executor.execute(context());
    assert.equal(result.ok, false);
    assert.equal(result.needsInput, true);
    assert.equal(result.questions?.length, 1);
    assert.equal(result.questions?.[0]?.question, "要不要联网调研？");
    assert.equal(calls, 1);
  });

  it("重试时把上次失败原因写进用户提示词", async () => {
    const { database, interceptor } = await prepare();
    const bodies: string[] = [];
    const executor = new LlmStageExecutor({
      database,
      interceptor,
      fetchImpl: async (_url, init) => {
        bodies.push(String(init?.body ?? ""));
        return sseResponse(['{"keywords":[],"competitor_analysis":[],"summary":"ok"}']);
      },
    });
    const result = await executor.execute(
      context({ attempt: 2, previousError: "输出无法解析为阶段 JSON" }),
    );
    assert.equal(result.ok, true);
    assert.ok(bodies[0]?.includes("上次尝试失败"));
    assert.ok(bodies[0]?.includes("输出无法解析为阶段 JSON"));
  });

  it("前端阶段直接输出文件即可，不再强制 JSON", async () => {
    const database = createDatabase();
    database.setAiLevel("low");
    const saved = await database.saveEndpoint(endpoint({ model: "frontend-model", apiKey: "sk-frontend" }));
    database.setRoleBinding("frontend", saved.id);
    const interceptor = new ActionInterceptor(database, new ApprovalHub());
    const executor = new LlmStageExecutor({
      database,
      interceptor,
      fetchImpl: async () =>
        sseResponse([
          "文件如下：\n\n### index.html\n```html\n<!doctype html><html><body><h1>我的待办</h1></body></html>\n```",
        ]),
    });
    const result = await executor.execute(
      context({
        stage: STAGE_DEFINITION_MAP.DEV_FRONTEND,
        role: "frontend",
        run: { ...context().run, currentStage: "DEV_FRONTEND" },
      }),
    );
    assert.equal(result.ok, true);
    assert.equal(result.output?._naturalOutput, true);
    assert.equal(result.output.files[0].path, "index.html");
    assert.match(result.output.files[0].content, /<h1>/);
  });

  it("UI 设计阶段直接输出 Markdown 也能被接收", async () => {
    const database = createDatabase();
    database.setAiLevel("low");
    const saved = await database.saveEndpoint(endpoint({ model: "ui-model", apiKey: "sk-ui" }));
    database.setRoleBinding("uiux", saved.id);
    const interceptor = new ActionInterceptor(database, new ApprovalHub());
    const executor = new LlmStageExecutor({
      database,
      interceptor,
      fetchImpl: async () =>
        sseResponse([
          "## 页面结构\n- 顶部：标题与输入框\n- 中间：待办列表，每项右侧删除按钮\n- 底部：清空已完成按钮\n\n## 配色\n主色 #f97316，背景 #11130f\n\n## 交互\n输入回车新增，点击删除移除，刷新后从 localStorage 恢复。",
        ]),
    });
    const result = await executor.execute(
      context({
        stage: STAGE_DEFINITION_MAP.UI_DESIGN,
        role: "uiux",
        run: { ...context().run, currentStage: "UI_DESIGN" },
      }),
    );
    assert.equal(result.ok, true);
    assert.equal(result.output?._naturalOutput, true);
    assert.match(result.output.summary, /页面结构/);
  });

  it("推理模型只输出思考时自动加大预算重试", async () => {
    const database = createDatabase();
    database.setAiLevel("low");
    const saved = await database.saveEndpoint(endpoint({ model: "frontend-model", apiKey: "sk-frontend" }));
    database.setRoleBinding("frontend", saved.id);
    const interceptor = new ActionInterceptor(database, new ApprovalHub());
    const bodies: string[] = [];
    const executor = new LlmStageExecutor({
      database,
      interceptor,
      fetchImpl: async (_url, init) => {
        bodies.push(String(init?.body ?? ""));
        if (bodies.length === 1) return reasoningOnlyResponse();
        return sseResponse(["### index.html\n```html\n<!doctype html><html><body>ok</body></html>\n```"]);
      },
    });
    const result = await executor.execute(
      context({
        stage: STAGE_DEFINITION_MAP.DEV_FRONTEND,
        role: "frontend",
        run: { ...context().run, currentStage: "DEV_FRONTEND" },
      }),
    );
    assert.equal(result.ok, true);
    assert.equal(bodies.length, 2);
    const first = JSON.parse(bodies[0] ?? "{}") as { max_tokens?: number };
    const second = JSON.parse(bodies[1] ?? "{}") as { max_tokens?: number };
    assert.equal(first.max_tokens, 16_384);
    assert.equal(second.max_tokens, 32_768);
    assert.equal(result.output.files[0].path, "index.html");
  });

  it("正文为空时用思考内容兜底，不再判无产出", async () => {
    const { database, interceptor } = await prepare();
    const reasoning = [
      "调研结论：",
      "- 竞品 A 采用看板布局，任务卡片支持拖拽",
      "- 竞品 B 提供任务依赖和里程碑",
      "- 建议一期做单文件 HTML 原型，后续再拆前后端",
      "- 验收重点：单文件可直接打开、无外部依赖、列表增删可用",
    ].join("\n");
    const executor = new LlmStageExecutor({
      database,
      interceptor,
      fetchImpl: async () => reasoningTextResponse(reasoning),
    });
    const result = await executor.execute(context());
    assert.equal(result.ok, true);
    assert.equal(result.output?._fromReasoning, true);
    assert.match(String(result.output?.summary ?? ""), /调研结论/);
  });

  it("模型拒绝过大的 max_tokens 时自动回退一档", async () => {
    const database = createDatabase();
    database.setAiLevel("low");
    const saved = await database.saveEndpoint(endpoint({ model: "frontend-model", apiKey: "sk-frontend" }));
    database.setRoleBinding("frontend", saved.id);
    const interceptor = new ActionInterceptor(database, new ApprovalHub());
    const bodies: string[] = [];
    const executor = new LlmStageExecutor({
      database,
      interceptor,
      fetchImpl: async (_url, init) => {
        bodies.push(String(init?.body ?? ""));
        if (bodies.length === 1) {
          return new Response("max_tokens too large for this model", { status: 400 });
        }
        return sseResponse(["### index.html\n```html\n<!doctype html><html><body>ok</body></html>\n```"]);
      },
    });
    const result = await executor.execute(
      context({
        stage: STAGE_DEFINITION_MAP.DEV_FRONTEND,
        role: "frontend",
        run: { ...context().run, currentStage: "DEV_FRONTEND" },
      }),
    );
    assert.equal(result.ok, true);
    const first = JSON.parse(bodies[0] ?? "{}") as { max_tokens?: number };
    const second = JSON.parse(bodies[1] ?? "{}") as { max_tokens?: number };
    assert.equal(first.max_tokens, 16_384);
    assert.equal(second.max_tokens, 8_192);
  });
});

describe("每步确认闸门", () => {
  async function prepareReal(
    executor: StageExecutor,
    options: { bindDispatcher?: boolean; fetchImpl?: typeof fetch } = {},
  ) {
    const database = createDatabase();
    database.setStepReviewEnabled(true);
    database.setAiLevel("low");
    const manager = await database.saveEndpoint(endpoint({ model: "manager-model", apiKey: "sk-manager" }));
    database.setRoleBinding("manager", manager.id);
    if (options.bindDispatcher !== false) {
      const dispatcher = await database.saveEndpoint(
        endpoint({ model: "dispatcher-model", apiKey: "sk-dispatcher" }),
      );
      database.setRoleBinding("dispatcher", dispatcher.id);
    }
    return {
      database,
      engine: new WorkflowEngine(
        database,
        () => executor,
        options.fetchImpl ? { fetchImpl: options.fetchImpl } : {},
      ),
    };
  }

  it("真实模式默认在阶段完成后暂停，确认后才交给下一个 AI", async () => {
    const executor = new ScriptedExecutor();
    const { engine } = await prepareReal(executor);
    const started = await engine.start(
      validateWorkflowStartInput({ projectName: "每步确认", requirement: "做一个应用" }),
    );
    const waiting = await engine.waitForCompletion(started.run.id);

    assert.equal(waiting.run.status, "awaiting_review");
    assert.equal(waiting.run.review?.kind, "step");
    assert.deepEqual(waiting.run.review?.stages, ["TRIAGE"]);
    // 确认前计划已经落库，用户可以带着范围一起审查
    assert.ok(waiting.run.plan);
    assert.equal(executor.calls.filter((call) => call.stage === "RESEARCH").length, 0, "未确认就不应进入下一阶段");

    const continued = await engine.confirmReview(started.run.id, []);
    assert.equal(continued.run.status, "running");
    const next = await engine.waitForCompletion(started.run.id);
    assert.equal(next.run.status, "awaiting_review");
    assert.deepEqual(next.run.review?.stages, ["RESEARCH"]);
    assert.equal(executor.calls.filter((call) => call.stage === "RESEARCH").length, 1);
  });

  it("阶段有文件但没选工作区时仍然暂停步骤确认", async () => {
    const executor = new ScriptedExecutor({
      RESEARCH: () => ({
        ok: true,
        output: { files: [{ path: "research.md", content: "# 调研" }] },
      }),
    });
    const { engine } = await prepareReal(executor);
    const started = await engine.start(
      validateWorkflowStartInput({ projectName: "无工作区", requirement: "做一个应用" }),
    );
    await engine.waitForCompletion(started.run.id);
    await engine.confirmReview(started.run.id, []);
    const second = await engine.waitForCompletion(started.run.id);
    assert.equal(second.run.status, "awaiting_review");
    assert.equal(second.run.review?.kind, "step");
    assert.deepEqual(second.run.review?.stages, ["RESEARCH"]);
    // 没选工作区时不展示待写文件，但仍要暂停
    assert.equal(second.run.review?.files.length, 0);
  });

  it("非开发阶段产出的文件在确认后写入工作区并记录", async () => {
    const workspace = mkdtempSync(join(tmpdir(), "aiworkflow-ws-"));
    try {
      const executor = new ScriptedExecutor({
        RESEARCH: () => ({
          ok: true,
          output: { summary: "调研完成", files: [{ path: "research.md", content: "# 调研\n\n竞品 A、B\n" }] },
        }),
      });
      const { database, engine } = await prepareReal(executor);
      database.setWorkspacePath(workspace);
      const started = await engine.start(
        validateWorkflowStartInput({ projectName: "文件产出", requirement: "做一个应用" }),
      );
      await engine.waitForCompletion(started.run.id);
      await engine.confirmReview(started.run.id, []);
      const second = await engine.waitForCompletion(started.run.id);
      assert.equal(second.run.review?.kind, "step");
      assert.ok(second.run.review?.files.some((file) => file.path === "research.md"));
      await engine.confirmReview(started.run.id, second.run.review?.files ?? []);
      assert.equal(existsSync(join(workspace, "research.md")), true);
      assert.deepEqual(engine.getRun(started.run.id).run.writtenFiles, ["research.md"]);
    } finally {
      rmSync(workspace, { recursive: true, force: true });
    }
  });

  it("退回修改会带着意见重做本阶段，并作废旧计划与跳过结果", async () => {
    let triageCalls = 0;
    const executor = new ScriptedExecutor({
      TRIAGE: () => {
        triageCalls += 1;
        return {
          ok: true,
          output:
            triageCalls === 1
              ? { scope: "fullstack", summary: "按全栈执行", stages: [] }
              : {
                  scope: "frontend_only",
                  summary: "只要前端",
                  stages: [{ id: "DEV_BACKEND", needed: false, reason: "用户只要前端" }],
                },
        };
      },
    });
    const { engine } = await prepareReal(executor);
    const started = await engine.start(
      validateWorkflowStartInput({ projectName: "退回修改", requirement: "做一个应用" }),
    );
    const waiting = await engine.waitForCompletion(started.run.id);
    assert.equal(waiting.run.plan?.scope, "fullstack");

    const rejected = await engine.rejectReview(started.run.id, "只要前端页面，不要后端", "restart");
    assert.equal(rejected.run.status, "running");
    assert.equal(rejected.run.plan, null, "退回任务划分后旧计划应作废");
    assert.equal(rejected.messages.at(-1)?.content, "只要前端页面，不要后端");

    const second = await engine.waitForCompletion(started.run.id);
    assert.equal(second.run.status, "awaiting_review");
    assert.deepEqual(second.run.review?.stages, ["TRIAGE"]);
    assert.equal(second.run.plan?.scope, "frontend_only");
    assert.equal(second.stages.find((stage) => stage.stage === "DEV_BACKEND")?.status, "skipped");
    const lastTriage = [...executor.calls].reverse().find((call) => call.stage === "TRIAGE");
    assert.ok(lastTriage?.messages.some((message) => message.content === "只要前端页面，不要后端"));
  });

  it("管理模型决定退回起点：回到需求分析而不是整条重来", async () => {
    const executor = new ScriptedExecutor();
    const routingBodies: string[] = [];
    const fetchImpl = (async (_url: string | URL | Request, init?: RequestInit) => {
      routingBodies.push(String(init?.body ?? ""));
      return new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  scope: "rework",
                  start_from: "ANALYSIS",
                  reason: "需求分析要按新方向重写",
                  instructions: "重写用户故事与验收条件",
                }),
              },
            },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }) as typeof fetch;
    const { engine } = await prepareReal(executor, { fetchImpl });
    const started = await engine.start(
      validateWorkflowStartInput({ projectName: "变更路由", requirement: "做一个应用" }),
    );
    await engine.waitForCompletion(started.run.id);
    await engine.confirmReview(started.run.id, []);
    const atResearch = await engine.waitForCompletion(started.run.id);
    assert.deepEqual(atResearch.run.review?.stages, ["RESEARCH"]);

    const rejected = await engine.rejectReview(
      started.run.id,
      "调研方向不对，按新方向重写需求分析",
      "auto",
    );
    assert.equal(rejected.run.currentStage, "ANALYSIS");
    assert.ok(rejected.run.plan, "计划仍然有效，不应清空");
    assert.equal(rejected.stages.find((stage) => stage.stage === "RESEARCH")?.status, "succeeded");
    assert.equal(rejected.stages.find((stage) => stage.stage === "ANALYSIS")?.status, "pending");
    const decision = rejected.messages.find((message) => message.kind === "decision");
    assert.ok(decision, "缺少管理模型的变更判断记录");
    assert.match(decision.content, /需求分析/);
    assert.ok(routingBodies[0]?.includes("变更路由"), "路由提示词没有发给管理模型");

    const next = await engine.waitForCompletion(started.run.id);
    assert.equal(next.run.status, "awaiting_review");
    assert.deepEqual(next.run.review?.stages, ["ANALYSIS"]);
  });

  it("手动只重做本步：只重置被退回的阶段", async () => {
    const executor = new ScriptedExecutor();
    const { engine } = await prepareReal(executor);
    const started = await engine.start(
      validateWorkflowStartInput({ projectName: "只重做本步", requirement: "做一个应用" }),
    );
    await engine.waitForCompletion(started.run.id);
    await engine.confirmReview(started.run.id, []);
    await engine.waitForCompletion(started.run.id);

    const rejected = await engine.rejectReview(started.run.id, "这一版结论太笼统", "current");
    assert.equal(rejected.run.currentStage, "RESEARCH");
    assert.equal(rejected.stages.find((stage) => stage.stage === "RESEARCH")?.status, "pending");
    const second = await engine.waitForCompletion(started.run.id);
    assert.equal(second.run.status, "awaiting_review");
    assert.deepEqual(second.run.review?.stages, ["RESEARCH"]);
  });

  it("关闭每步确认后自动连续执行", async () => {
    const executor = new ScriptedExecutor();
    const { database, engine } = await prepareReal(executor);
    database.setStepReviewEnabled(false);
    const started = await engine.start(
      validateWorkflowStartInput({ projectName: "自动推进", requirement: "做一个应用" }),
    );
    const detail = await engine.waitForCompletion(started.run.id);
    assert.equal(detail.run.status, "completed");
    assert.equal(detail.run.review, null);
  });

  it("内置数据模式不触发每步确认", async () => {
    const database = createDatabase();
    database.setStepReviewEnabled(true);
    const manager = await database.saveEndpoint(endpoint({ model: "manager-model", apiKey: "sk-manager" }));
    database.setRoleBinding("manager", manager.id);
    const engine = new WorkflowEngine(database, () => new ScriptedExecutor());
    const started = await engine.start(
      validateWorkflowStartInput({ projectName: "内置数据", requirement: "做一个应用" }),
    );
    const detail = await engine.waitForCompletion(started.run.id);
    assert.equal(detail.run.status, "completed");
  });
});







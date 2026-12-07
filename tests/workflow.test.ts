import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { AppDatabase } from "../src/main/database";
import type { SecretCipher } from "../src/main/secret-cipher";
import { MockStageExecutor } from "../src/main/stage-executor";
import { WorkflowEngine } from "../src/main/workflow-engine";
import { ROLE_IDS } from "../src/shared/roles";
import { STAGE_DEFINITIONS, STAGE_GROUPS } from "../src/shared/workflow";
import { validateApiEndpointInput, validateWorkflowStartInput } from "../src/shared/validation";
import { validateRunStartInput } from "../src/shared/attachment-validation";
import type { ApiEndpointInput } from "../src/shared/types";

class TestCipher implements SecretCipher {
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
  // 这些用例验证状态机自动推进；每步确认由 interaction.test.ts 单独覆盖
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

function createEngine(database: AppDatabase): WorkflowEngine {
  return new WorkflowEngine(database, (_mode, failStages) => new MockStageExecutor({ failStages }));
}

afterEach(() => {
  while (databases.length > 0) databases.pop()?.close();
});

describe("角色绑定", () => {
  it("默认包含全部角色且均未绑定", async () => {
    const database = createDatabase();
    const state = await database.getRoleBindingState();

    assert.equal(state.bindings.length, ROLE_IDS.length);
    assert.deepEqual(state.bindings.map((binding) => binding.role), [...ROLE_IDS]);
    assert.equal(state.managerBound, false);
    assert.equal(state.runnable, false);
    assert.ok(state.issues.some((issue) => issue.role === "manager" && issue.level === "blocking"));
  });

  it("角色个性化按角色保存并读取", () => {
    const database = createDatabase();
    database.saveRoleCustomization("product", "先结论后依据", "PRD 必须包含验收标准");
    const product = database.getRoleCustomization("product");
    assert.equal(product.style, "先结论后依据");
    assert.equal(product.customPrompt, "PRD 必须包含验收标准");
    assert.ok(product.updatedAt > 0);
    assert.equal(database.getRoleCustomization("uiux").customPrompt, "");

    database.saveRoleCustomization("product", "", "");
    assert.equal(database.getRoleCustomization("product").style, "");
  });

  it("manager 未绑定时启动被拦截", async () => {
    const database = createDatabase();
    const engine = createEngine(database);
    await assert.rejects(
      engine.start(validateWorkflowStartInput({ projectName: "演示", requirement: "做一个 App" })),
      /管理模型（manager）尚未绑定/,
    );
  });

  it("绑定 manager 后可运行，并保留未绑定角色", async () => {
    const database = createDatabase();
    const managerEndpoint = await database.saveEndpoint(endpoint({ model: "manager-model", apiKey: "sk-manager" }));
    database.setRoleBinding("manager", managerEndpoint.id);

    const state = await database.getRoleBindingState();
    assert.equal(state.managerBound, true);
    assert.equal(state.runnable, true);
    assert.equal(state.bindings.find((binding) => binding.role === "researcher")?.endpointId, null);
  });

  it("manager 与其他角色共用同一把密钥时阻断运行", async () => {
    const database = createDatabase();
    const shared = await database.saveEndpoint(endpoint({ model: "shared-model", apiKey: "sk-shared" }));
    database.setRoleBinding("manager", shared.id);
    database.setRoleBinding("researcher", shared.id);

    const state = await database.getRoleBindingState();
    assert.equal(state.runnable, false);
    assert.ok(state.issues.some((issue) => issue.role === "researcher" && issue.level === "blocking"));
  });

  it("删除端点后绑定自动解除", async () => {
    const database = createDatabase();
    const saved = await database.saveEndpoint(endpoint({ apiKey: "sk-manager" }));
    database.setRoleBinding("manager", saved.id);
    assert.equal((await database.getRoleBindingState()).managerBound, true);

    database.deleteEndpoint(saved.id);
    const state = await database.getRoleBindingState();
    assert.equal(state.managerBound, false);
    assert.equal(state.runnable, false);
  });

  it("拒绝绑定不存在的端点", () => {
    const database = createDatabase();
    assert.throws(() => database.setRoleBinding("manager", "not-exists"), /端点不存在/);
  });
});

describe("工作流状态机", () => {
  async function prepare(): Promise<{ database: AppDatabase; engine: WorkflowEngine }> {
    const database = createDatabase();
    const managerEndpoint = await database.saveEndpoint(endpoint({ model: "manager-model", apiKey: "sk-manager" }));
    database.setRoleBinding("manager", managerEndpoint.id);
    return { database, engine: createEngine(database) };
  }

  it("阶段分组顺序符合状态机定义", () => {
    assert.deepEqual(STAGE_GROUPS[0], ["INIT"]);
    assert.deepEqual(STAGE_GROUPS[1], ["TRIAGE"]);
    assert.deepEqual(STAGE_GROUPS[2], ["RESEARCH"]);
    const parallel = STAGE_GROUPS.find((group) => group.length === 3);
    assert.deepEqual(parallel, ["DEV_BACKEND", "DEV_FRONTEND", "TEST_PLAN"]);
    assert.equal(STAGE_GROUPS.at(-1)?.[0], "DONE");
    assert.equal(STAGE_DEFINITIONS.length, 13);
  });

  it("mock 数据跑通含调研阶段的完整流程", async () => {
    const { engine } = await prepare();
    const started = await engine.start(
      validateWorkflowStartInput({ projectName: "内容社区", requirement: "做一个类似小红书的 App" }),
    );
    const detail = await engine.waitForCompletion(started.run.id);

    assert.equal(detail.run.status, "completed");
    assert.equal(detail.stages.length, STAGE_DEFINITIONS.length);
    assert.ok(detail.stages.every((stage) => stage.status === "succeeded"));

    const research = detail.stages.find((stage) => stage.stage === "RESEARCH");
    assert.equal(research?.role, "researcher");
    const output = research?.output as { keywords: string[]; competitor_analysis: unknown[] };
    assert.ok(Array.isArray(output.keywords) && output.keywords.length > 0);
    assert.ok(Array.isArray(output.competitor_analysis) && output.competitor_analysis.length > 0);

    const acceptance = detail.stages.find((stage) => stage.stage === "ACCEPTANCE");
    assert.equal((acceptance?.output as { verdict: string }).verdict, "PASS");
  });

  it("运行模式由当前 AI 程度推导，不再接受界面指定", async () => {
    const { database, engine } = await prepare();

    // 默认 OFF：内置数据
    const off = await engine.start(
      validateWorkflowStartInput({ projectName: "OFF", requirement: "验证内置数据" }),
    );
    assert.equal(off.run.mode, "mock");
    await engine.waitForCompletion(off.run.id);

    // 切到 HIGH：真实模型（执行器由测试注入，只校验模式落库）
    database.setAiLevel("high");
    const high = await engine.start(
      validateWorkflowStartInput({ projectName: "HIGH", requirement: "验证真实模型" }),
    );
    assert.equal(high.run.mode, "real");
    await engine.waitForCompletion(high.run.id);
  });

  it("连续两次失败后升级到 manager 并继续完成", async () => {
    const { engine } = await prepare();
    const started = await engine.start(
      validateWorkflowStartInput({
        projectName: "升级验证",
        requirement: "验证升级机制",
        failStages: [{ stage: "TESTING", times: 2 }],
      }),
    );
    const detail = await engine.waitForCompletion(started.run.id);

    assert.equal(detail.run.status, "completed");
    const testing = detail.stages.find((stage) => stage.stage === "TESTING");
    assert.equal(testing?.status, "succeeded");
    assert.equal(testing?.role, "manager");
    assert.equal(testing?.escalated, true);
    assert.equal(testing?.attempts, 3);
  });

  it("三次都失败时运行标记为失败并保留错误", async () => {
    const { engine } = await prepare();
    const started = await engine.start(
      validateWorkflowStartInput({
        projectName: "失败验证",
        requirement: "验证失败路径",
        failStages: [{ stage: "ANALYSIS", times: 5 }],
      }),
    );
    const detail = await engine.waitForCompletion(started.run.id);

    assert.equal(detail.run.status, "failed");
    assert.match(detail.run.error ?? "", /需求分析失败/);
    const analysis = detail.stages.find((stage) => stage.stage === "ANALYSIS");
    assert.equal(analysis?.status, "failed");
    assert.equal(analysis?.attempts, 3);
    // 后续阶段保持未执行
    assert.equal(detail.stages.find((stage) => stage.stage === "UI_DESIGN")?.status, "pending");
  });

  it("失败后可以断点续跑，已完成阶段不重复执行", async () => {
    const { database, engine } = await prepare();
    const started = await engine.start(
      validateWorkflowStartInput({
        projectName: "续跑验证",
        requirement: "验证断点续跑",
        failStages: [{ stage: "ANALYSIS", times: 5 }],
      }),
    );
    const failed = await engine.waitForCompletion(started.run.id);
    assert.equal(failed.run.status, "failed");

    const researchBefore = failed.stages.find((stage) => stage.stage === "RESEARCH");
    const resumed = await engine.resume(started.run.id);
    assert.equal(resumed.run.status, "running");
    const completed = await engine.waitForCompletion(started.run.id);

    assert.equal(completed.run.status, "completed");
    const researchAfter = completed.stages.find((stage) => stage.stage === "RESEARCH");
    assert.equal(researchAfter?.attempts, researchBefore?.attempts);
    assert.equal(researchAfter?.startedAt, researchBefore?.startedAt);
    assert.equal(database.getRun(started.run.id)?.run.status, "completed");
  });

  it("已完成的运行不允许续跑", async () => {
    const { engine } = await prepare();
    const started = await engine.start(
      validateWorkflowStartInput({ projectName: "完成验证", requirement: "验证" }),
    );
    await engine.waitForCompletion(started.run.id);
    await assert.rejects(engine.resume(started.run.id), /已完成/);
  });

  it("附件随运行持久化，续跑与历史读取都不丢", async () => {
    const { database, engine } = await prepare();
    const started = await engine.start(
      validateRunStartInput({
        projectName: "附件验证",
        requirement: "按附件推进",
        attachments: [
          { kind: "file", name: "需求.md", excerpt: "必须支持拖拽上传" },
          { kind: "url", name: "参考站", source: "https://example.com", excerpt: "竞品支持批量导入" },
        ],
      }),
    );
    assert.equal(started.run.attachments.length, 2);
    assert.equal(started.run.attachments[0]?.name, "需求.md");
    assert.equal(started.run.attachments[0]?.excerpt, "必须支持拖拽上传");

    const completed = await engine.waitForCompletion(started.run.id);
    assert.equal(completed.run.status, "completed");
    assert.equal(completed.run.attachments.length, 2);

    const reloaded = database.getRun(started.run.id);
    assert.equal(reloaded?.run.attachments.length, 2);
    assert.equal(reloaded?.run.attachments[1]?.source, "https://example.com");
    assert.equal(database.listRuns().find((run) => run.id === started.run.id)?.attachments.length, 2);
  });

  it("运行参数校验拒绝空需求与非法注入", () => {
    assert.throws(() => validateWorkflowStartInput({ projectName: "x", requirement: "  " }), /需求描述不能为空/);
    assert.throws(
      () => validateWorkflowStartInput({ projectName: "x", requirement: "y", failStages: [{ stage: "NOPE", times: 1 }] }),
      /失败注入的阶段无效/,
    );
    assert.throws(
      () => validateWorkflowStartInput({ projectName: "x", requirement: "y", failStages: [{ stage: "RESEARCH", times: 9 }] }),
      /0 到 5/,
    );
  });
});

describe("运行归档与删除", () => {
  it("归档只从默认列表隐藏，恢复后重新可见", () => {
    const database = createDatabase();
    const run = database.createRun("归档测试", "验证归档与恢复", "mock").run;
    database.updateRun(run.id, { status: "cancelled" });

    const archived = database.setRunArchived(run.id, true);
    assert.ok(archived.archivedAt && archived.archivedAt > 0);
    assert.equal(database.listRuns().some((item) => item.id === run.id), false, "归档后不应出现在默认列表");
    assert.equal(database.listRuns(true).some((item) => item.id === run.id), true, "归档列表应包含该运行");
    assert.equal(database.getRun(run.id)?.run.archivedAt, archived.archivedAt, "归档不应删除阶段数据");

    const restored = database.setRunArchived(run.id, false);
    assert.equal(restored.archivedAt, null);
    assert.equal(database.listRuns().some((item) => item.id === run.id), true, "恢复后应回到默认列表");

    const manualId = database.ensureManualRun();
    assert.equal(database.listRuns(true).some((item) => item.id === manualId), false, "内置工具运行不应出现在历史里");
    assert.throws(() => database.setRunArchived(manualId, true), /内置运行不能归档/);
    assert.throws(() => database.deleteRun(manualId), /内置运行不能删除/);
  });

  it("运行中的运行拒绝归档和删除", () => {
    const database = createDatabase();
    const engine = createEngine(database);
    const run = database.createRun("运行中保护", "还在跑", "mock").run;

    assert.throws(() => engine.setArchived(run.id, true), /运行中的任务不能归档或删除/);
    assert.throws(() => engine.deleteRun(run.id), /运行中的任务不能归档或删除/);

    database.updateRun(run.id, { status: "cancelled" });
    assert.ok(engine.setArchived(run.id, true).archivedAt);
  });

  it("删除会级联清理阶段、日志、对话，但保留已发生的 token 用量", async () => {
    const database = createDatabase();
    const savedEndpoint = await database.saveEndpoint(endpoint());
    const run = database.createRun("删除测试", "验证级联删除", "mock").run;
    database.updateRun(run.id, { status: "cancelled" });
    database.addRunMessage({ runId: run.id, role: "user", kind: "guidance", content: "补充说明" });
    database.logStageEvent({
      runId: run.id,
      stage: "RESEARCH",
      attempt: 1,
      role: "researcher",
      level: "info",
      message: "阶段日志",
    });
    database.recordLlmUsage({
      endpointId: savedEndpoint.id,
      runId: run.id,
      stage: "RESEARCH",
      role: "researcher",
      promptTokens: 60,
      completionTokens: 40,
      totalTokens: 100,
      estimated: false,
    });
    assert.ok((database.getRun(run.id)?.stages.length ?? 0) > 0);

    database.deleteRun(run.id);

    assert.equal(database.getRun(run.id), null);
    assert.equal(database.listRuns(true).some((item) => item.id === run.id), false);
    assert.equal(database.listRunMessages(run.id).length, 0);
    assert.equal(database.listStageLogs(run.id).length, 0);
    const quota = database.getQuotaState();
    assert.equal(
      quota.endpoints.find((item) => item.endpointId === savedEndpoint.id)?.usedTokens,
      100,
      "删除历史不应把已消耗的 token 台账一起删掉",
    );
  });
});

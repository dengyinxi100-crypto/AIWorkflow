import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { AppDatabase } from "../src/main/database";
import type { SecretCipher } from "../src/main/secret-cipher";
import { MockStageExecutor } from "../src/main/stage-executor";
import { WorkflowEngine } from "../src/main/workflow-engine";
import {
  REPORT_TABS,
  hasStageOutput,
  tabById,
  tabForStage,
  toAcceptanceView,
  toCodeView,
  toEngineStageView,
  toEscalationView,
  toIntegrationView,
  toPrdView,
  toResearchView,
  toTaskDivisionView,
  toTestView,
  toUiDesignView,
} from "../src/shared/stage-view";
import { validateWorkflowStartInput } from "../src/shared/validation";
import { STAGE_IDS } from "../src/shared/workflow";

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
  databases.push(database);
  return database;
}

afterEach(() => {
  while (databases.length > 0) databases.pop()?.close();
});

describe("阶段产出视图模型", () => {
  it("调研报告：完整契约字段全部解析", () => {
    const view = toResearchView({
      keywords: ["看板 SaaS 竞品", "RBAC 权限模型"],
      competitor_analysis: [
        {
          name: "参考产品 A",
          url: "https://example.com/a",
          core_features: ["看板拖拽", "成员权限"],
          ui_style: "三栏结构",
          worth_copying: ["详情用抽屉"],
        },
      ],
      excerpts: [{ name: "参考产品 A", url: "https://example.com/a", text: "卡片展示负责人与截止时间" }],
      summary: "建议仿照三栏结构",
    });

    assert.deepEqual(view.keywords, ["看板 SaaS 竞品", "RBAC 权限模型"]);
    assert.equal(view.competitors.length, 1);
    assert.equal(view.competitors[0]?.name, "参考产品 A");
    assert.deepEqual(view.competitors[0]?.worthCopying, ["详情用抽屉"]);
    assert.equal(view.excerpts.length, 1);
    assert.equal(view.summary, "建议仿照三栏结构");
  });

  it("调研报告：字段缺失或类型错误时退化为空值而不抛错", () => {
    const empty = toResearchView(null);
    assert.deepEqual(empty.keywords, []);
    assert.deepEqual(empty.competitors, []);
    assert.equal(empty.summary, "");

    const wrong = toResearchView({
      keywords: "单个关键词",
      competitor_analysis: ["不是对象", { core_features: "单个功能", worth_copying: [1, null, "有效项"] }],
      summary: 42,
    });
    assert.deepEqual(wrong.keywords, ["单个关键词"]);
    assert.equal(wrong.competitors.length, 1);
    assert.equal(wrong.competitors[0]?.name, "未命名竞品");
    assert.deepEqual(wrong.competitors[0]?.coreFeatures, ["单个功能"]);
    assert.deepEqual(wrong.competitors[0]?.worthCopying, ["1", "有效项"]);
    assert.equal(wrong.summary, "42");
  });

  it("调研报告：兼容驼峰与下划线两种字段名", () => {
    const view = toResearchView({
      competitor_analysis: [{ name: "B", coreFeatures: ["x"], uiStyle: "深色", worthCopying: ["y"] }],
    });
    assert.deepEqual(view.competitors[0]?.coreFeatures, ["x"]);
    assert.equal(view.competitors[0]?.uiStyle, "深色");
    assert.deepEqual(view.competitors[0]?.worthCopying, ["y"]);
  });

  it("PRD：用户故事缺 id 时自动补号", () => {
    const view = toPrdView({
      summary: "首期聚焦任务闭环",
      userStories: [{ title: "创建项目" }, { id: "US9", title: "看板流转", acceptance: ["可拖拽"] }],
    });
    assert.equal(view.userStories[0]?.id, "US1");
    assert.equal(view.userStories[1]?.id, "US9");
    assert.deepEqual(view.userStories[1]?.acceptance, ["可拖拽"]);
  });

  it("UI 设计：props 对象转成键值列表", () => {
    const view = toUiDesignView({
      layout: "三栏",
      colorTheme: "深色",
      components: [{ name: "TaskCard", props: { id: "string", dueDate: "string" } }, { props: {} }],
    });
    assert.equal(view.components[0]?.props.length, 2);
    assert.equal(view.components[0]?.props[0]?.name, "id");
    assert.equal(view.components[1]?.name, "组件 2");
    assert.deepEqual(view.components[1]?.props, []);
  });

  it("任务拆解：任务与接口契约解析，method 统一大写", () => {
    const view = toTaskDivisionView({
      tasks: [{ id: "T1", type: "backend", desc: "建表", dependsOn: [] }, { desc: "前端看板" }],
      apiContract: [{ method: "get", path: "/api/tasks", response: "{ items: [] }" }],
    });
    assert.equal(view.tasks.length, 2);
    assert.equal(view.tasks[1]?.id, "T2");
    assert.equal(view.tasks[1]?.type, "未分类");
    assert.equal(view.apiContract[0]?.method, "GET");
  });

  it("代码产物：统计行数并解析构建命令与阻塞项", () => {
    const view = toCodeView({
      files: [{ path: "server/routes/tasks.ts", content: "line1\nline2\nline3" }, { content: "" }],
      blockers: ["缺少对象存储配置"],
      androidBuildCommand: "gradle assembleRelease",
    });
    assert.equal(view.files[0]?.lines, 3);
    assert.equal(view.files[1]?.path, "未命名文件 2");
    assert.equal(view.files[1]?.lines, 0);
    assert.deepEqual(view.blockers, ["缺少对象存储配置"]);
    assert.equal(view.buildCommand, "gradle assembleRelease");
  });

  it("集成与测试：冲突、结论、用例结果与本地命令", () => {
    const integration = toIntegrationView({ merged: ["a.ts"], conflicts: ["枚举命名不一致"], notes: "已统一" });
    assert.deepEqual(integration.merged, ["a.ts"]);
    assert.deepEqual(integration.conflicts, ["枚举命名不一致"]);
    assert.equal(integration.notes, "已统一");

    const test = toTestView({
      cases: [{ id: "TC1", title: "分页返回 200", expect: "items 为数组" }, { title: "权限校验", result: "fail" }],
      verdict: "pass",
      localCommands: [{ tool: "postman", cmd: "newman run ./tests/collection.json" }],
    });
    assert.equal(test.cases[1]?.id, "TC2");
    assert.equal(test.cases[1]?.result, "FAIL");
    assert.equal(test.verdict, "PASS");
    assert.equal(test.localCommands[0]?.tool, "postman");
  });

  it("验收：分数支持数字与数字字符串，pass 非布尔时为 null", () => {
    const numeric = toAcceptanceView({ score: 88, checklist: [{ item: "US1", pass: true }, { item: "US2" }], verdict: "PASS" });
    assert.equal(numeric.score, 88);
    assert.equal(numeric.checklist[0]?.pass, true);
    assert.equal(numeric.checklist[1]?.pass, null);

    const textual = toAcceptanceView({ score: "92", checklist: [], verdict: "pass" });
    assert.equal(textual.score, 92);
    assert.equal(textual.verdict, "PASS");

    const invalid = toAcceptanceView({ score: "优秀" });
    assert.equal(invalid.score, null);
  });

  it("升级信息：存在 _escalation 时返回三段说明", () => {
    const view = toEscalationView({
      summary: "x",
      _escalation: { from: "tester", reason: "原角色连续失败", fix: "由管理模型接管" },
    });
    assert.deepEqual(view, { from: "tester", reason: "原角色连续失败", fix: "由管理模型接管" });
    assert.equal(toEscalationView({ summary: "x" }), null);
    assert.equal(toEscalationView({ _escalation: {} }), null);
  });

  it("引擎阶段：字段翻译成中文标签并剔除 summary/deliverables", () => {
    const view = toEngineStageView({
      stage: "INIT",
      mode: "mock",
      projectName: "任务看板",
      plan: "先调研后开发",
      summary: "不应出现在字段区",
      deliverables: ["调研报告"],
    });
    assert.equal(view.summary, "不应出现在字段区");
    assert.deepEqual(view.deliverables, ["调研报告"]);
    const labels = view.fields.map((field) => field.label);
    assert.ok(labels.includes("项目名称"));
    assert.ok(labels.includes("执行计划"));
    assert.ok(!labels.includes("summary"));
  });

  it("hasStageOutput 区分空产出与有效产出", () => {
    assert.equal(hasStageOutput(null), false);
    assert.equal(hasStageOutput(undefined), false);
    assert.equal(hasStageOutput({}), false);
    assert.equal(hasStageOutput(""), false);
    assert.equal(hasStageOutput([]), false);
    assert.equal(hasStageOutput({ summary: "x" }), true);
    assert.equal(hasStageOutput("文本产出"), true);
  });

  it("报告 Tab 覆盖全部有角色阶段，且阶段映射唯一", () => {
    const covered = new Set(REPORT_TABS.flatMap((tab) => tab.stages));
    const roleStages = STAGE_IDS.filter((stage) => stage !== "INIT" && stage !== "DONE");
    for (const stage of roleStages) {
      assert.ok(covered.has(stage), `阶段 ${stage} 未归入任何报告 Tab`);
      assert.ok(tabForStage(stage), `阶段 ${stage} 映射不到 Tab`);
    }
    assert.equal(tabForStage("INIT"), null);
    assert.equal(tabForStage("DONE"), null);
    assert.equal(tabById("research").label, "调研报告");
  });
});

describe("阶段日志持久化与回溯", () => {
  async function prepare() {
    const database = createDatabase();
    const endpoint = await database.saveEndpoint({
      provider: "openai",
      baseUrl: "https://api.openai.com/v1",
      apiKey: "sk-test-secret",
      model: "gpt-4o-mini",
      supportsReasoning: false,
      enabled: true,
    });
    database.setRoleBinding("manager", endpoint.id);
    const engine = new WorkflowEngine(database, (_mode, failStages) => new MockStageExecutor({ failStages }));
    return { database, engine };
  }

  it("运行结束后仍能按运行 ID 取回动作日志", async () => {
    const { engine } = await prepare();
    const started = await engine.start(
      validateWorkflowStartInput({ projectName: "任务看板", requirement: "做一个团队任务看板 SaaS" }),
    );
    await engine.waitForCompletion(started.run.id);

    const logs = engine.listStageLogs(started.run.id);
    assert.ok(logs.length >= 12, `日志条数不足：${logs.length}`);
    assert.ok(logs.every((entry) => entry.runId === started.run.id));
    assert.ok(logs.some((entry) => entry.stage === "RESEARCH" && entry.level === "info"));
    // 顺序稳定：按自增主键升序
    const ids = logs.map((entry) => entry.id);
    assert.deepEqual(ids, [...ids].sort((a, b) => a - b));
  });

  it("失败注入会产生 warn 级日志并记录升级尝试", async () => {
    const { engine } = await prepare();
    const started = await engine.start(
      validateWorkflowStartInput({
        projectName: "升级验证",
        requirement: "验证日志中的升级记录",
        failStages: [{ stage: "TESTING", times: 2 }],
      }),
    );
    await engine.waitForCompletion(started.run.id);

    const testingLogs = engine.listStageLogs(started.run.id).filter((entry) => entry.stage === "TESTING");
    assert.ok(testingLogs.some((entry) => entry.level === "warn"), "缺少失败告警日志");
    assert.ok(
      testingLogs.some((entry) => entry.role === "manager" && entry.attempt === 3),
      "缺少管理模型接管日志",
    );
  });

  it("运行 ID 无效时拒绝查询", async () => {
    const { engine } = await prepare();
    assert.throws(() => engine.listStageLogs(""), /运行 ID 无效/);
    assert.throws(() => engine.listStageLogs(42), /运行 ID 无效/);
    assert.deepEqual(engine.listStageLogs("不存在的运行"), []);
  });
});

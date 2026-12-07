import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { AppDatabase } from "../src/main/database";
import { estimateTokens, extractFinishReason, extractUsage, streamChat } from "../src/main/llm-client";
import type { SecretCipher } from "../src/main/secret-cipher";
import { toStageReply } from "../src/shared/stage-reply";
import { STAGE_IDS } from "../src/shared/workflow";
import { validateApiEndpointInput, validateQuotaTokens } from "../src/shared/validation";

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

async function seedEndpoint(database: AppDatabase, model = "gpt-4o-mini") {
  return database.saveEndpoint({
    provider: "openai",
    baseUrl: "https://api.openai.com/v1",
    apiKey: "sk-test-secret",
    model,
    supportsReasoning: false,
    enabled: true,
  });
}

describe("token 用量采集", () => {
  it("按服务商解析 usage 字段", () => {
    assert.deepEqual(
      extractUsage("openai", { usage: { prompt_tokens: 120, completion_tokens: 45, total_tokens: 165 } }),
      { promptTokens: 120, completionTokens: 45, totalTokens: 165 },
    );
    assert.deepEqual(
      extractUsage("anthropic", { type: "message_start", message: { usage: { input_tokens: 88 } } }),
      { promptTokens: 88, completionTokens: 0 },
    );
    assert.deepEqual(
      extractUsage("anthropic", { type: "message_delta", usage: { output_tokens: 31 } }),
      { promptTokens: 0, completionTokens: 31 },
    );
    assert.deepEqual(
      extractUsage("gemini", { usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 20, totalTokenCount: 30 } }),
      { promptTokens: 10, completionTokens: 20, totalTokens: 30 },
    );
    assert.equal(extractUsage("openai", { choices: [{ delta: { content: "x" } }] }), null);
    assert.equal(extractUsage("openai", null), null);
  });

  it("字符估算对中文与英文都给出正数", () => {
    assert.equal(estimateTokens(""), 0);
    assert.ok(estimateTokens("你好世界") >= 4);
    assert.ok(estimateTokens("hello world") >= 2);
  });

  it("流式响应末尾的 usage 事件被采集", async () => {
    const chunks = [
      'data: {"choices":[{"delta":{"content":"你"}}]}\n\n',
      'data: {"choices":[{"delta":{"content":"好"}}]}\n\n',
      'data: {"choices":[],"usage":{"prompt_tokens":30,"completion_tokens":12,"total_tokens":42}}\n\n',
      "data: [DONE]\n\n",
    ];
    const encoder = new TextEncoder();
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
        controller.close();
      },
    });

    const result = await streamChat(
      {
        endpoint: { provider: "openai", baseUrl: "https://example.com/v1", model: "m" },
        apiKey: "sk-secret",
        messages: [{ role: "user", content: "hi" }],
      },
      {
        fetchImpl: async () =>
          new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } }),
      },
    );

    assert.equal(result.ok, true);
    assert.equal(result.text, "你好");
    assert.deepEqual(result.usage, { promptTokens: 30, completionTokens: 12, totalTokens: 42, estimated: false });
  });

  it("供应商不返回 usage 时按字符估算并标记", async () => {
    const chunks = ['data: {"choices":[{"delta":{"content":"你好"}}]}\n\n', "data: [DONE]\n\n"];
    const encoder = new TextEncoder();
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
        controller.close();
      },
    });

    const result = await streamChat(
      {
        endpoint: { provider: "openai", baseUrl: "https://example.com/v1", model: "m" },
        apiKey: "sk-secret",
        messages: [{ role: "user", content: "hi" }],
      },
      {
        fetchImpl: async () =>
          new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } }),
      },
    );

    assert.equal(result.usage.estimated, true);
    assert.ok(result.usage.totalTokens > 0);
    assert.equal(result.usage.totalTokens, result.usage.promptTokens + result.usage.completionTokens);
  });

  it("网关不认识 stream_options 时降级重试", async () => {
    let calls = 0;
    const bodies: string[] = [];
    const encoder = new TextEncoder();
    const result = await streamChat(
      {
        endpoint: { provider: "openai", baseUrl: "https://example.com/v1", model: "m" },
        apiKey: "sk-secret",
        messages: [{ role: "user", content: "hi" }],
      },
      {
        fetchImpl: async (_url, init) => {
          calls += 1;
          bodies.push(String(init?.body ?? ""));
          if (calls === 1) {
            return new Response("unknown field stream_options", { status: 400 });
          }
          const body = new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(encoder.encode('data: {"choices":[{"delta":{"content":"ok"}}]}\n\n'));
              controller.enqueue(encoder.encode("data: [DONE]\n\n"));
              controller.close();
            },
          });
          return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
        },
      },
    );

    assert.equal(calls, 2, "应当降级重试一次");
    assert.ok(bodies[0].includes("stream_options"), "首次请求应带 stream_options");
    assert.ok(!bodies[1].includes("stream_options"), "降级请求不应带 stream_options");
    assert.equal(result.ok, true);
    assert.equal(result.text, "ok");
  });

  it("与 usage 无关的 400 不重试", async () => {
    let calls = 0;
    const result = await streamChat(
      {
        endpoint: { provider: "openai", baseUrl: "https://example.com/v1", model: "m" },
        apiKey: "sk-secret",
        messages: [{ role: "user", content: "hi" }],
      },
      {
        fetchImpl: async () => {
          calls += 1;
          return new Response("model not found", { status: 400 });
        },
      },
    );

    assert.equal(calls, 1);
    assert.equal(result.ok, false);
    assert.match(result.error ?? "", /HTTP 400/);
  });

  it("调用失败时也返回用量，避免台账漏记", async () => {
    const result = await streamChat(
      {
        endpoint: { provider: "openai", baseUrl: "https://example.com/v1", model: "m" },
        apiKey: "sk-secret",
        messages: [{ role: "user", content: "hi" }],
      },
      { fetchImpl: async () => new Response("boom", { status: 500 }) },
    );

    assert.equal(result.ok, false);
    assert.ok(result.usage.totalTokens > 0);
  });
});

describe("额度台账", () => {
  it("新端点默认未设额度，剩余为 null", async () => {
    const database = createDatabase();
    const endpoint = await seedEndpoint(database);
    const state = database.getQuotaState();
    const item = state.endpoints.find((entry) => entry.endpointId === endpoint.id);

    assert.equal(item?.quotaTokens, 0);
    assert.equal(item?.remainingTokens, null);
    assert.equal(item?.usedRatio, null);
    assert.equal(item?.usedTokens, 0);
    assert.equal(item?.callCount, 0);
  });

  it("保存端点时写入额度上限", async () => {
    const database = createDatabase();
    const endpoint = await seedEndpoint(database);
    await database.saveEndpoint({
      id: endpoint.id,
      provider: "openai",
      baseUrl: "https://api.openai.com/v1",
      model: "gpt-4o-mini",
      supportsReasoning: false,
      enabled: true,
      quotaTokens: 250_000,
    });

    const item = database.getQuotaState().endpoints.find((entry) => entry.endpointId === endpoint.id);
    assert.equal(item?.quotaTokens, 250_000);
    assert.equal(item?.remainingTokens, 250_000);
  });

  it("累计用量、剩余额度与占比", async () => {
    const database = createDatabase();
    const endpoint = await seedEndpoint(database);
    database.setEndpointQuota(endpoint.id, 1000);

    database.recordLlmUsage({
      endpointId: endpoint.id,
      runId: null,
      stage: "RESEARCH",
      role: "researcher",
      promptTokens: 300,
      completionTokens: 200,
      totalTokens: 500,
      estimated: false,
    });
    database.recordLlmUsage({
      endpointId: endpoint.id,
      runId: null,
      stage: "ANALYSIS",
      role: "product",
      promptTokens: 100,
      completionTokens: 100,
      totalTokens: 200,
      estimated: true,
    });

    const item = database.getQuotaState().endpoints.find((entry) => entry.endpointId === endpoint.id);
    assert.equal(item?.usedTokens, 700);
    assert.equal(item?.remainingTokens, 300);
    assert.equal(item?.usedRatio, 0.7);
    assert.equal(item?.callCount, 2);
    assert.equal(item?.estimatedCallCount, 1);
    assert.ok((item?.lastUsedAt ?? 0) > 0);
  });

  it("用量超过额度时剩余为 0、占比封顶 1", async () => {
    const database = createDatabase();
    const endpoint = await seedEndpoint(database);
    database.setEndpointQuota(endpoint.id, 100);
    database.recordLlmUsage({
      endpointId: endpoint.id,
      runId: null,
      stage: "",
      role: "",
      promptTokens: 200,
      completionTokens: 200,
      totalTokens: 400,
      estimated: false,
    });

    const item = database.getQuotaState().endpoints.find((entry) => entry.endpointId === endpoint.id);
    assert.equal(item?.remainingTokens, 0);
    assert.equal(item?.usedRatio, 1);
  });

  it("负数与非法用量按 0 记录", async () => {
    const database = createDatabase();
    const endpoint = await seedEndpoint(database);
    database.recordLlmUsage({
      endpointId: endpoint.id,
      runId: null,
      stage: "",
      role: "",
      promptTokens: -50,
      completionTokens: Number.NaN,
      totalTokens: -1,
      estimated: false,
    });

    const item = database.getQuotaState().endpoints.find((entry) => entry.endpointId === endpoint.id);
    assert.equal(item?.usedTokens, 0);
    assert.equal(item?.callCount, 1);
  });

  it("端点已删除时用量记录被静默跳过", async () => {
    const database = createDatabase();
    const endpoint = await seedEndpoint(database);
    database.deleteEndpoint(endpoint.id);
    assert.doesNotThrow(() =>
      database.recordLlmUsage({
        endpointId: endpoint.id,
        runId: null,
        stage: "",
        role: "",
        promptTokens: 10,
        completionTokens: 10,
        totalTokens: 20,
        estimated: false,
      }),
    );
    assert.equal(database.getQuotaState().endpoints.length, 0);
  });

  it("清零用量保留额度上限", async () => {
    const database = createDatabase();
    const endpoint = await seedEndpoint(database);
    database.setEndpointQuota(endpoint.id, 5000);
    database.recordLlmUsage({
      endpointId: endpoint.id,
      runId: null,
      stage: "",
      role: "",
      promptTokens: 100,
      completionTokens: 100,
      totalTokens: 200,
      estimated: false,
    });
    database.resetEndpointUsage(endpoint.id);

    const item = database.getQuotaState().endpoints.find((entry) => entry.endpointId === endpoint.id);
    assert.equal(item?.usedTokens, 0);
    assert.equal(item?.callCount, 0);
    assert.equal(item?.quotaTokens, 5000);
  });

  it("额度状态带上绑定角色", async () => {
    const database = createDatabase();
    const endpoint = await seedEndpoint(database);
    database.setRoleBinding("manager", endpoint.id);
    database.setRoleBinding("researcher", endpoint.id);

    const item = database.getQuotaState().endpoints.find((entry) => entry.endpointId === endpoint.id);
    assert.deepEqual([...(item?.roles ?? [])].sort(), ["manager", "researcher"]);
  });

  it("合计值汇总所有端点", async () => {
    const database = createDatabase();
    const first = await seedEndpoint(database, "model-a");
    const second = await seedEndpoint(database, "model-b");
    database.setEndpointQuota(first.id, 1000);
    database.setEndpointQuota(second.id, 2000);
    database.recordLlmUsage({
      endpointId: first.id,
      runId: null,
      stage: "",
      role: "",
      promptTokens: 10,
      completionTokens: 20,
      totalTokens: 30,
      estimated: false,
    });

    const state = database.getQuotaState();
    assert.equal(state.totalQuotaTokens, 3000);
    assert.equal(state.totalUsedTokens, 30);
  });

  it("非法额度与端点 ID 被拒绝", async () => {
    const database = createDatabase();
    const endpoint = await seedEndpoint(database);
    assert.throws(() => database.setEndpointQuota("", 100), /端点 ID 无效/);
    assert.throws(() => database.setEndpointQuota("不存在", 100), /端点不存在/);
    assert.throws(() => database.setEndpointQuota(endpoint.id, -1), /不小于 0/);
    assert.throws(() => database.resetEndpointUsage("不存在"), /端点不存在/);
  });

  it("额度校验拒绝非数字与负数", () => {
    assert.equal(validateQuotaTokens(1000), 1000);
    assert.equal(validateQuotaTokens(0), 0);
    assert.throws(() => validateQuotaTokens(-1), /不小于 0/);
    assert.throws(() => validateQuotaTokens("100"), /不小于 0/);
    assert.throws(() => validateQuotaTokens(Number.NaN), /不小于 0/);
  });

  it("端点入参校验透传额度字段", () => {
    const parsed = validateApiEndpointInput({
      provider: "openai",
      baseUrl: "https://api.openai.com/v1",
      model: "gpt-4o-mini",
      supportsReasoning: false,
      enabled: true,
      quotaTokens: 12_345,
    });
    assert.equal(parsed.quotaTokens, 12_345);

    assert.throws(
      () =>
        validateApiEndpointInput({
          provider: "openai",
          baseUrl: "https://api.openai.com/v1",
          model: "gpt-4o-mini",
          supportsReasoning: false,
          enabled: true,
          quotaTokens: -5,
        }),
      /额度上限/,
    );
  });
});

describe("阶段对话回复", () => {
  it("调研阶段给出结论、竞品与指标", () => {
    const reply = toStageReply("RESEARCH", {
      summary: "建议采用三栏结构",
      keywords: ["看板竞品", "RBAC"],
      competitor_analysis: [
        { name: "产品 A", url: "https://a", core_features: ["拖拽"], ui_style: "三栏", worth_copying: ["抽屉详情"] },
        { name: "产品 B", url: "https://b", core_features: ["标签"], ui_style: "单列", worth_copying: [] },
      ],
      excerpts: [{ name: "产品 A", url: "https://a", text: "正文" }],
    });

    assert.equal(reply.headline, "建议采用三栏结构");
    assert.equal(reply.points.length, 4);
    assert.ok(reply.metrics.includes("竞品 2 家"));
    assert.ok(reply.metrics.includes("关键词 2 个"));
    assert.equal(reply.hasContent, true);
  });

  it("测试执行阶段统计通过与失败", () => {
    const reply = toStageReply("TESTING", {
      cases: [
        { id: "TC1", title: "列表分页", result: "PASS" },
        { id: "TC2", title: "权限校验", result: "PASS" },
        { id: "TC3", title: "评论通知", result: "FAIL" },
      ],
      verdict: "FAIL",
      localCommands: [{ tool: "postman", cmd: "newman run ./tests/collection.json" }],
    });

    assert.match(reply.headline, /通过 2 条，失败 1 条/);
    assert.ok(reply.points.some((point) => point.includes("TC3")));
    assert.ok(reply.metrics.includes("通过 2"));
    assert.ok(reply.metrics.includes("失败 1"));
  });

  it("验收阶段给出评分与未通过项", () => {
    const reply = toStageReply("ACCEPTANCE", {
      score: 88,
      verdict: "PASS",
      checklist: [
        { item: "US1", pass: true },
        { item: "US2", pass: false },
      ],
    });

    assert.match(reply.headline, /88 分/);
    assert.ok(reply.points.some((point) => point.includes("未通过") && point.includes("US2")));
    assert.ok(reply.metrics.includes("未通过 1"));
  });

  it("代码阶段统计文件数与行数", () => {
    const reply = toStageReply("DEV_BACKEND", {
      files: [
        { path: "server/a.ts", content: "line1\nline2\nline3" },
        { path: "server/b.ts", content: "only" },
      ],
      blockers: ["缺少迁移脚本"],
    });

    assert.match(reply.headline, /2 个文件，共 4 行/);
    assert.ok(reply.points.some((point) => point.includes("阻塞")));
    assert.ok(reply.metrics.includes("文件 2 个"));
  });

  it("自然产出的阶段用 summary 兜底显示", () => {
    const reply = toStageReply("UI_DESIGN", {
      summary: "页面结构：顶部输入框 + 待办列表\n每项右侧删除按钮\n配色：橙色主色",
      _naturalOutput: true,
    });
    assert.equal(reply.hasContent, true);
    assert.match(reply.headline, /页面结构/);
    assert.ok(reply.points.some((point) => point.includes("删除按钮")));
  });

  it("空产出与异常形状不抛错", () => {
    for (const stage of STAGE_IDS) {
      for (const value of [null, undefined, "", 42, [], { unexpected: true }]) {
        const reply = toStageReply(stage, value);
        assert.equal(typeof reply.headline, "string");
        assert.ok(Array.isArray(reply.points));
        assert.ok(Array.isArray(reply.metrics));
      }
    }
    assert.equal(toStageReply("RESEARCH", null).hasContent, false);
  });

  it("引擎阶段回落到摘要与交付物", () => {
    const reply = toStageReply("DONE", {
      summary: "全部阶段已完成",
      deliverables: ["调研报告", "PRD"],
      projectName: "任务看板",
    });

    assert.equal(reply.headline, "全部阶段已完成");
    assert.deepEqual(reply.points, ["调研报告", "PRD"]);
    assert.ok(reply.metrics.some((metric) => metric.includes("任务看板")));
  });
});

describe("结束原因", () => {
  it("能从 OpenAI / Anthropic / Gemini 事件里提取 finish reason", () => {
    assert.equal(extractFinishReason("openai", { choices: [{ finish_reason: "length" }] }), "length");
    assert.equal(extractFinishReason("anthropic", { delta: { stop_reason: "max_tokens" } }), "max_tokens");
    assert.equal(extractFinishReason("gemini", { candidates: [{ finishReason: "MAX_TOKENS" }] }), "MAX_TOKENS");
    assert.equal(extractFinishReason("openai", { choices: [] }), "");
  });
});

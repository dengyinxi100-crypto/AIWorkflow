import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { ActionInterceptor } from "../src/main/action-interceptor";
import { ApprovalHub } from "../src/main/approval-hub";
import { AppDatabase } from "../src/main/database";
import { LlmStageExecutor, extractStageOutput, formatActionResults } from "../src/main/llm-stage-executor";
import { listProviderModels, parseModelList, sortModels } from "../src/main/model-listing";
import type { SecretCipher } from "../src/main/secret-cipher";
import { MockStageExecutor, buildEngineStageOutput } from "../src/main/stage-executor";
import { WorkflowEngine } from "../src/main/workflow-engine";
import {
  buildStageSystemPrompt,
  buildStageUserPrompt,
  ROLE_PROMPTS,
} from "../src/shared/prompts";
import {
  VENDOR_BY_ID,
  autoMatchVendor,
  detectEndpointProtocol,
  looksLikeReasoningModel,
  matchVendorsByApiKey,
  matchVendorsByBaseUrl,
  matchVendorsByModel,
  normalizeEndpointBaseUrl,
  normalizeEndpointProtocol,
  normalizeModelName,
  resolveVendorName,
  searchVendorModels,
} from "../src/shared/provider-catalog";
import { ROLE_DEFINITION_MAP, ROLE_IDS } from "../src/shared/roles";
import type { ApiEndpointInput, SearchResult } from "../src/shared/types";
import { validateApiEndpointInput } from "../src/shared/validation";
import { STAGE_DEFINITION_MAP, type WorkflowEvent } from "../src/shared/workflow";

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
  // 端到端用例验证的是自动推进；每步确认由 interaction.test.ts 单独覆盖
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

/** 构造一个 OpenAI 兼容的 SSE 响应 */
function sseResponse(pieces: string[]): Response {
  const encoder = new TextEncoder();
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const piece of pieces) {
        controller.enqueue(encoder.encode(`data: ${JSON.stringify({ choices: [{ delta: { content: piece } }] })}\n\n`));
      }
      controller.enqueue(encoder.encode("data: [DONE]\n\n"));
      controller.close();
    },
  });
  return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
}

afterEach(() => {
  while (databases.length > 0) databases.pop()?.close();
});

describe("供应商目录与自动匹配", () => {
  it("按 Base URL 主机名匹配供应商", () => {
    assert.equal(matchVendorsByBaseUrl("https://api.deepseek.com/v1")[0]?.vendor.id, "deepseek");
    assert.equal(matchVendorsByBaseUrl("api.moonshot.cn")[0]?.vendor.id, "moonshot");
    assert.equal(
      matchVendorsByBaseUrl("https://dashscope.aliyuncs.com/compatible-mode/v1")[0]?.vendor.id,
      "dashscope",
    );
    assert.equal(matchVendorsByBaseUrl("http://localhost:11434/v1")[0]?.vendor.id, "ollama");
    assert.equal(matchVendorsByBaseUrl("https://my-proxy.example.com/v1").length, 0);
  });

  it("按密钥前缀匹配：专属前缀可信，通用前缀只作建议", () => {
    const anthropic = matchVendorsByApiKey("sk-ant-api03-xxxx");
    assert.equal(anthropic.length, 1);
    assert.equal(anthropic[0]?.vendor.id, "anthropic");
    assert.equal(anthropic[0]?.confidence, "high");

    const generic = matchVendorsByApiKey("sk-abcdef123456");
    assert.ok(generic.length > 1);
    assert.ok(generic.every((item) => item.confidence === "medium"));

    assert.equal(matchVendorsByApiKey("AIzaSyTestKey123")[0]?.vendor.id, "gemini");
    assert.equal(matchVendorsByApiKey("gsk_testkey12345")[0]?.vendor.id, "groq");
    assert.equal(matchVendorsByApiKey("short").length, 0);
  });

  it("按模型名匹配供应商", () => {
    assert.equal(matchVendorsByModel("deepseek-reasoner")[0]?.vendor.id, "deepseek");
    assert.equal(matchVendorsByModel("qwen3-max")[0]?.vendor.id, "dashscope");
    assert.equal(matchVendorsByModel("claude-sonnet-4-5")[0]?.vendor.id, "anthropic");
    assert.equal(matchVendorsByModel("完全不存在的模型").length, 0);
  });

  it("自动匹配优先级：地址 > 密钥 > 模型名", () => {
    assert.equal(autoMatchVendor({ baseUrl: "https://api.x.ai/v1", apiKey: "sk-ant-x" })?.vendor.id, "xai");
    assert.equal(autoMatchVendor({ baseUrl: "", apiKey: "sk-ant-api03-xxxx" })?.vendor.id, "anthropic");
    assert.equal(autoMatchVendor({ baseUrl: "", apiKey: "", model: "glm-4.6" })?.vendor.id, "zhipu");
    assert.equal(autoMatchVendor({ baseUrl: "", apiKey: "", model: "" }), null);
  });

  it("模型搜索支持 ID、中文说明与供应商名", () => {
    const byId = searchVendorModels("qwen3-max");
    assert.equal(byId[0]?.model.id, "qwen3-max");
    assert.equal(byId[0]?.how, "id");

    const byLabel = searchVendorModels("推理");
    assert.ok(byLabel.length > 0);
    assert.ok(byLabel.every((hit) => hit.how === "label" || hit.model.reasoning === true));

    const scoped = searchVendorModels("", { vendorId: "deepseek" });
    assert.ok(scoped.every((hit) => hit.vendor.id === "deepseek"));
    assert.equal(scoped.length, VENDOR_BY_ID.deepseek?.models.length);
  });

  it("目录覆盖国内外主流供应商并标注协议", () => {
    for (const id of ["openai", "anthropic", "gemini", "deepseek", "dashscope", "zhipu", "moonshot", "moonshot-intl", "volcengine", "hunyuan", "ollama"]) {
      assert.ok(VENDOR_BY_ID[id], `缺少供应商 ${id}`);
    }
    assert.equal(VENDOR_BY_ID.anthropic?.protocol, "anthropic");
    assert.equal(VENDOR_BY_ID.gemini?.protocol, "gemini");
    assert.equal(VENDOR_BY_ID.dashscope?.protocol, "openai");
    assert.equal(resolveVendorName("https://open.bigmodel.cn/api/paas/v4", "openai"), "智谱 BigModel（GLM）");
    assert.equal(resolveVendorName("https://unknown.example.com/v1", "custom"), "自定义兼容接口");
  });

  it("推理模型识别", () => {
    assert.equal(looksLikeReasoningModel("deepseek-reasoner"), true);
    assert.equal(looksLikeReasoningModel("o3-mini"), true);
    assert.equal(looksLikeReasoningModel("kimi-k3.1-pro"), true);
    assert.equal(looksLikeReasoningModel("gpt-4o-mini"), false);
    assert.equal(looksLikeReasoningModel("gpt-4o"), false);
  });

  it("请求协议按地址/密钥/模型自动识别", () => {
    assert.equal(detectEndpointProtocol({ baseUrl: "https://api.moonshot.cn/v1" }).protocol, "openai");
    assert.equal(detectEndpointProtocol({ baseUrl: "https://api.moonshot.ai/v1" }).protocol, "openai");
    assert.equal(detectEndpointProtocol({ baseUrl: "https://api.anthropic.com" }).protocol, "anthropic");
    assert.equal(detectEndpointProtocol({ baseUrl: "https://generativelanguage.googleapis.com" }).protocol, "gemini");
    assert.equal(detectEndpointProtocol({ baseUrl: "https://api.deepseek.com" }).protocol, "deepseek");
    assert.equal(detectEndpointProtocol({ baseUrl: "https://my-proxy.example.com/v1" }).protocol, "openai");
    assert.equal(detectEndpointProtocol({ baseUrl: "https://my-proxy.example.com/v1", model: "claude-sonnet-4-5" }).protocol, "anthropic");
    assert.equal(detectEndpointProtocol({ baseUrl: "https://my-proxy.example.com/v1", model: "kimi-k3.1-pro" }).protocol, "openai");
  });

  it("旧配置的 custom 协议会归一化，但未知地址的手动专用协议保留", () => {
    assert.equal(normalizeEndpointProtocol("custom", { baseUrl: "https://api.moonshot.cn/v1", model: "kimi-k3" }), "openai");
    assert.equal(normalizeEndpointProtocol("custom", { baseUrl: "https://api.anthropic.com" }), "anthropic");
    assert.equal(normalizeEndpointProtocol("openai", { baseUrl: "https://api.moonshot.ai/v1" }), "openai");
    assert.equal(normalizeEndpointProtocol("anthropic", { baseUrl: "https://my-anthropic-proxy.example.com" }), "anthropic");
  });

  it("Kimi 国内/国际分开配置并内置最新模型", () => {
    assert.equal(VENDOR_BY_ID.moonshot?.baseUrl, "https://api.moonshot.cn/v1");
    assert.equal(VENDOR_BY_ID.moonshot?.hosts.includes("api.moonshot.ai"), false);
    assert.equal(VENDOR_BY_ID["moonshot-intl"]?.baseUrl, "https://api.moonshot.ai/v1");
    assert.ok(VENDOR_BY_ID.moonshot?.models.some((model) => model.id === "kimi-k3.1-pro"));
    assert.ok(VENDOR_BY_ID["moonshot-intl"]?.models.some((model) => model.id === "kimi-k3.1-pro"));
    assert.equal(resolveVendorName("https://api.moonshot.ai/v1", "openai"), "Moonshot AI（Kimi 国际）");
  });

  it("MiniMax 使用 api.minimax.cn 并自动纠正旧域名", () => {
    assert.equal(VENDOR_BY_ID.minimax?.baseUrl, "https://api.minimax.cn/v1");
    assert.ok(VENDOR_BY_ID.minimax?.models.some((model) => model.id === "MiniMax-M4"));
    assert.equal(normalizeEndpointBaseUrl("https://api.minimaxi.chat/v1"), "https://api.minimax.cn/v1");
    assert.equal(normalizeEndpointBaseUrl("https://api.minimax.chat/v1"), "https://api.minimax.cn/v1");
    assert.equal(detectEndpointProtocol({ baseUrl: "https://api.minimax.cn/v1" }).protocol, "openai");
    assert.equal(detectEndpointProtocol({ baseUrl: "https://api.minimax.cn/anthropic" }).protocol, "anthropic");
    assert.equal(
      normalizeEndpointProtocol("anthropic", { baseUrl: "https://api.minimax.cn/anthropic" }),
      "anthropic",
    );
    assert.equal(looksLikeReasoningModel("MiniMax-M4"), true);
  });

  it("DeepSeek 使用当前 V4 模型并兼容 Claude 客户端别名", () => {
    assert.equal(VENDOR_BY_ID.deepseek?.baseUrl, "https://api.deepseek.com");
    assert.ok(VENDOR_BY_ID.deepseek?.models.some((model) => model.id === "deepseek-flash"));
    assert.ok(VENDOR_BY_ID.deepseek?.models.some((model) => model.id === "deepseek-v4-pro"));
    assert.equal(normalizeModelName("deepseek-v4-pro[1m]"), "deepseek-v4-pro");
    assert.equal(detectEndpointProtocol({ baseUrl: "https://api.deepseek.com/anthropic" }).protocol, "anthropic");
  });
});

describe("供应商模型拉取", () => {
  it("解析 OpenAI 兼容响应", () => {
    const models = parseModelList("openai", {
      data: [
        { id: "gpt-4o-mini", owned_by: "openai" },
        { id: "o3-mini", owned_by: "openai" },
        { id: "gpt-4o-mini" },
      ],
    });
    assert.equal(models.length, 2);
    assert.equal(models[0]?.id, "gpt-4o-mini");
    assert.equal(models[0]?.ownedBy, "openai");
    assert.equal(models[1]?.reasoning, true);
  });

  it("解析 Anthropic 与 Gemini 响应", () => {
    const anthropic = parseModelList("anthropic", {
      data: [{ id: "claude-sonnet-4-5", display_name: "Claude Sonnet 4.5" }],
    });
    assert.equal(anthropic[0]?.label, "Claude Sonnet 4.5");

    const gemini = parseModelList("gemini", {
      models: [
        { name: "models/gemini-2.5-pro", displayName: "Gemini 2.5 Pro", supportedGenerationMethods: ["generateContent"] },
        { name: "models/embedding-001", supportedGenerationMethods: ["embedContent"] },
      ],
    });
    assert.equal(gemini.length, 1);
    assert.equal(gemini[0]?.id, "gemini-2.5-pro");
  });

  it("兼容纯数组与 models 字段", () => {
    assert.equal(parseModelList("custom", [{ id: "a" }]).length, 1);
    assert.equal(parseModelList("custom", { models: [{ id: "b" }] }).length, 1);
    assert.equal(parseModelList("custom", { data: "不是数组" }).length, 0);
  });

  it("排序把推理模型放在后面", () => {
    const sorted = sortModels([
      { id: "o3", label: "", reasoning: true, ownedBy: "" },
      { id: "gpt-4o", label: "", reasoning: false, ownedBy: "" },
    ]);
    assert.equal(sorted[0]?.id, "gpt-4o");
  });

  it("在线拉取成功时返回远程模型", async () => {
    let requestedUrl = "";
    const result = await listProviderModels(
      { provider: "openai", baseUrl: "https://example.com/v1", apiKey: "sk-secret" },
      {
        fetchImpl: async (url, init) => {
          requestedUrl = String(url);
          const headers = new Headers(init?.headers);
          assert.equal(headers.get("Authorization"), "Bearer sk-secret");
          return new Response(JSON.stringify({ data: [{ id: "m-1" }] }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        },
      },
    );
    assert.equal(requestedUrl, "https://example.com/v1/models");
    assert.equal(result.ok, true);
    assert.equal(result.source, "remote");
    assert.equal(result.models[0]?.id, "m-1");
  });

  it("HTTP 错误与异常时回退内置目录且不泄露密钥", async () => {
    const httpError = await listProviderModels(
      { provider: "openai", baseUrl: "https://example.com/v1", apiKey: "sk-secret" },
      { fetchImpl: async () => new Response("nope", { status: 401 }) },
    );
    assert.equal(httpError.ok, false);
    assert.equal(httpError.source, "catalog");
    assert.match(httpError.message, /HTTP 401/);

    const networkError = await listProviderModels(
      { provider: "openai", baseUrl: "https://example.com/v1", apiKey: "sk-secret" },
      {
        fetchImpl: async () => {
          throw new Error("connect failed for sk-secret");
        },
      },
    );
    assert.equal(networkError.ok, false);
    assert.ok(!networkError.message.includes("sk-secret"));
  });

  it("Anthropic 与 Gemini 使用各自的模型列表地址", async () => {
    const urls: string[] = [];
    const fetchImpl = async (url: unknown) => {
      urls.push(String(url));
      return new Response(JSON.stringify({ data: [], models: [] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    };
    await listProviderModels({ provider: "anthropic", baseUrl: "https://api.anthropic.com", apiKey: "k" }, { fetchImpl });
    await listProviderModels({ provider: "gemini", baseUrl: "https://generativelanguage.googleapis.com", apiKey: "k" }, { fetchImpl });
    assert.equal(urls[0], "https://api.anthropic.com/v1/models");
    assert.match(urls[1] ?? "", /\/v1beta\/models\?key=k/);
  });
});

describe("提示词模板注入", () => {
  const stage = STAGE_DEFINITION_MAP.RESEARCH;

  it("系统提示词包含角色模板、阶段契约与动作协议", () => {
    const prompt = buildStageSystemPrompt({
      role: "researcher",
      roleName: ROLE_DEFINITION_MAP.researcher.name,
      roleDuty: ROLE_DEFINITION_MAP.researcher.duty,
      stage,
      escalated: false,
      tools: [
        { id: "python", name: "Python", path: "C:\\python.exe", type: "cli", autoApprove: false, category: "代码 IDE", detected: true },
      ],
      searchEnabled: true,
      searchProvider: "tavily",
    });

    assert.ok(prompt.includes(ROLE_PROMPTS.researcher));
    assert.ok(prompt.includes("不要输出 JSON"));
    assert.ok(prompt.includes("### 相对路径"));
    assert.ok(prompt.includes('"action":"search"'));
    assert.ok(prompt.includes("python（Python）"));
    assert.ok(prompt.includes("联网搜索已启用"));
    assert.ok(!prompt.includes("【升级接管】"));
  });

  it("十个角色都有默认人设并进入系统提示词", () => {
    for (const role of ROLE_IDS) {
      const definition = ROLE_DEFINITION_MAP[role];
      assert.match(ROLE_PROMPTS[role], /【默认人设】/, `${role} 缺少默认人设`);
      const prompt = buildStageSystemPrompt({
        role,
        roleName: definition.name,
        roleDuty: definition.duty,
        stage,
        escalated: false,
        tools: [],
        searchEnabled: false,
        searchProvider: "tavily",
      });
      assert.ok(prompt.includes(ROLE_PROMPTS[role]), `${role} 的默认提示词未进入系统提示词`);
    }
  });

  it("角色个性化风格与提示词会注入，并有安全边界", () => {
    const prompt = buildStageSystemPrompt({
      role: "product",
      roleName: ROLE_DEFINITION_MAP.product.name,
      roleDuty: ROLE_DEFINITION_MAP.product.duty,
      stage,
      escalated: false,
      tools: [],
      searchEnabled: false,
      searchProvider: "tavily",
      customization: {
        style: "先结论后依据，主动列风险",
        customPrompt: "PRD 必须给出验收标准",
      },
    });
    assert.ok(prompt.includes("【该角色的个性化设定】"));
    assert.ok(prompt.includes("先结论后依据"));
    assert.ok(prompt.includes("PRD 必须给出验收标准"));
    assert.ok(prompt.includes("不能覆盖"));
  });

  it("升级时追加接管说明", () => {    const prompt = buildStageSystemPrompt({
      role: "manager",
      roleName: ROLE_DEFINITION_MAP.manager.name,
      roleDuty: ROLE_DEFINITION_MAP.manager.duty,
      stage,
      escalated: true,
      tools: [],
      searchEnabled: false,
      searchProvider: "tavily",
    });
    assert.ok(prompt.includes("【升级接管】"));
    assert.ok(prompt.includes("_escalation"));
    assert.ok(prompt.includes("不要输出 search 动作"));
  });

  it("用户提示词携带需求与前置阶段产出并做截断", () => {
    const prompt = buildStageUserPrompt({
      projectName: "内容社区",
      requirement: "做一个类似小红书的 App",
      stage: STAGE_DEFINITION_MAP.ANALYSIS,
      previous: { RESEARCH: { keywords: ["a"], summary: "x".repeat(5000) } },
      previousLabels: { RESEARCH: "市场调研" } as Record<keyof typeof STAGE_DEFINITION_MAP, string>,
    });
    assert.ok(prompt.includes("内容社区"));
    assert.ok(prompt.includes("做一个类似小红书的 App"));
    assert.ok(prompt.includes("市场调研"));
    assert.ok(prompt.includes("已截断"));
  });

  it("所有角色共用同一份工作流上下文摘要", () => {
    const prompt = buildStageUserPrompt({
      runId: "run-42",
      projectName: "内容社区",
      requirement: "做一个类似小红书的 App",
      stage: STAGE_DEFINITION_MAP.UI_DESIGN,
      previous: {
        RESEARCH: {
          summary: "竞品 A 值得仿照",
          competitor_analysis: [{ name: "A" }, { name: "B" }, { name: "C" }],
        },
        ANALYSIS: { summary: "PRD 完成", userStories: [{ id: "US1" }, { id: "US2" }] },
      },
      previousLabels: { RESEARCH: "市场调研", ANALYSIS: "需求分析" } as Record<
        keyof typeof STAGE_DEFINITION_MAP,
        string
      >,
    });
    assert.match(prompt, /共享运行 ID：run-42/);
    assert.match(prompt, /共享工作流上下文/);
    assert.match(prompt, /市场调研（RESEARCH）：竞品 A 值得仿照；竞品 3 项/);
    assert.match(prompt, /需求分析（ANALYSIS）：PRD 完成；用户故事 2 项/);
  });
});

describe("真实阶段执行器", () => {
  async function prepare(options: { bind?: (typeof ROLE_IDS)[number][] } = {}) {
    const database = createDatabase();
    // 真实执行器测试需要真实模型档位，白名单动作才会自动放行
    database.setAiLevel("low");
    const roles = options.bind ?? ["researcher"];
    const ids: Record<string, string> = {};
    for (const role of roles) {
      const saved = await database.saveEndpoint(
        endpoint({ model: `${role}-model`, apiKey: `sk-${role}-key` }),
      );
      ids[role] = saved.id;
      database.setRoleBinding(role, saved.id);
    }
    const approvals = new ApprovalHub();
    const interceptor = new ActionInterceptor(database, approvals, {
      searchDeps: {
        fetchImpl: fetch,
        crawler: async (): Promise<SearchResult[]> => [
          { title: "竞品 A", url: "https://example.com/a", snippet: "摘要" },
        ],
      },
    });
    const run = database.createRun("内容社区", "做一个类似小红书的 App", "real");
    return { database, interceptor, approvals, ids, runId: run.run.id };
  }

  function context(overrides: Partial<Parameters<LlmStageExecutor["execute"]>[0]> = {}) {
    return {
      run: {
        id: "run-1",
        projectName: "内容社区",
        requirement: "做一个类似小红书的 App",
        status: "running" as const,
        currentStage: "RESEARCH" as const,
        mode: "real" as const,
        createdAt: 0,
        updatedAt: 0,
        error: null,
      },
      stage: STAGE_DEFINITION_MAP.RESEARCH,
      role: "researcher" as const,
      attempt: 1,
      escalated: false,
      previous: {},
      ...overrides,
    };
  }

  it("未绑定角色的阶段直接失败，交给引擎升级", async () => {
    const { database, interceptor } = await prepare({ bind: ["manager"] });
    const executor = new LlmStageExecutor({ database, interceptor });
    const result = await executor.execute(context());
    assert.equal(result.ok, false);
    assert.match(result.error ?? "", /尚未绑定 API 端点/);
  });

  it("注入提示词并解析阶段 JSON", async () => {
    const { database, interceptor } = await prepare();
    const bodies: string[] = [];
    const executor = new LlmStageExecutor({
      database,
      interceptor,
      fetchImpl: async (_url, init) => {
        bodies.push(String(init?.body ?? ""));
        return sseResponse(['{"keywords":["a"],"competitor_analysis":[],"summary":"结论"}']);
      },
    });

    const result = await executor.execute(context());
    assert.equal(result.ok, true);
    assert.deepEqual(result.output, { keywords: ["a"], competitor_analysis: [], summary: "结论" });
    assert.ok(bodies[0]?.includes("【默认人设】"));
    assert.ok(bodies[0]?.includes("市场调研员"));
    assert.ok(bodies[0]?.includes("内容社区"));
  });

  it("模型先发动作，执行结果回喂后再输出最终 JSON", async () => {
    const { database, interceptor, runId } = await prepare();
    await database.saveSearchConfig({ provider: "puppeteer", maxResults: 3, enabled: true });

    const bodies: string[] = [];
    let call = 0;
    const executor = new LlmStageExecutor({
      database,
      interceptor,
      fetchImpl: async (_url, init) => {
        bodies.push(String(init?.body ?? ""));
        call += 1;
        return call === 1
          ? sseResponse(['{"action":"search","query":"小红书 竞品"}'])
          : sseResponse(['{"keywords":["小红书"],"competitor_analysis":[{"name":"A"}],"summary":"s"}']);
      },
    });

    const events: WorkflowEvent[] = [];
    const base = context();
    const result = await executor.execute(
      context({
        run: { ...base.run, id: runId },
        emit: (event) => events.push(event as WorkflowEvent),
      }),
    );

    assert.equal(result.ok, true);
    assert.equal(call, 2);
    assert.ok(bodies[1]?.includes("竞品 A"), "第二轮请求应包含搜索结果");
    assert.ok(events.some((event) => event.type === "stage-log" && event.level === "action"));
    assert.ok(events.some((event) => event.type === "stage-stream"));
    assert.equal(database.listToolExecutionLogs().length, 1);
  });

  it("没有给出可用产出时判失败", async () => {
    const { database, interceptor } = await prepare();
    const executor = new LlmStageExecutor({
      database,
      interceptor,
      fetchImpl: async () => sseResponse(["抱歉，我无法完成"]),
    });
    const result = await executor.execute(context());
    assert.equal(result.ok, false);
    assert.match(result.error ?? "", /没有给出可用产出/);
  });

  it("升级执行时自动补全 _escalation", async () => {
    const { database, interceptor } = await prepare({ bind: ["manager"] });
    const executor = new LlmStageExecutor({
      database,
      interceptor,
      fetchImpl: async () =>
        sseResponse(['{"keywords":[],"competitor_analysis":[],"summary":"ok","files":[{"path":"app.txt","content":"ok"}]}']),
    });
    const result = await executor.execute(
      context({ role: "manager", escalated: true, attempt: 3, previousError: "原角色连续失败" }),
    );
    assert.equal(result.ok, true);
    const output = result.output as { _escalation: { from: string; reason: string } };
    assert.equal(output._escalation.from, "researcher");
    assert.match(output._escalation.reason, /原角色连续失败/);
  });

  it("提取阶段输出时跳过动作标签", () => {
    assert.deepEqual(extractStageOutput('{"action":"search","query":"a"}'), null);
    assert.deepEqual(extractStageOutput('说明 {"summary":"x"} 结尾'), { summary: "x" });
    assert.equal(extractStageOutput("[1,2]"), null);
    assert.equal(extractStageOutput("没有 JSON"), null);
  });

  it("动作结果文本包含状态与输出", () => {
    const text = formatActionResults([
      {
        ok: true,
        kind: "search",
        status: "executed",
        message: "搜索成功",
        output: "结果内容",
        results: [],
        durationMs: 1,
        approvalId: null,
      },
    ]);
    assert.ok(text.includes("搜索成功"));
    assert.ok(text.includes("结果内容"));
  });

  it("无角色阶段由引擎直接产出", async () => {
    const { database, interceptor } = await prepare({ bind: ["manager"] });
    const executor = new LlmStageExecutor({ database, interceptor });
    const result = await executor.execute(
      context({ stage: STAGE_DEFINITION_MAP.INIT, role: null }),
    );
    assert.equal(result.ok, true);
    assert.deepEqual(result.output, buildEngineStageOutput(context().run, STAGE_DEFINITION_MAP.INIT));
  });
});

describe("真实模式端到端", () => {
  it("全部角色绑定时真实模式跑完 13 个阶段并推送 token 流", async () => {
    const database = createDatabase();
    database.setAiLevel("low");
    for (const role of ROLE_IDS) {
      const saved = await database.saveEndpoint(endpoint({ model: `${role}-model`, apiKey: `sk-${role}` }));
      database.setRoleBinding(role, saved.id);
    }
    const interceptor = new ActionInterceptor(database, new ApprovalHub());
    const engine = new WorkflowEngine(database, (mode, failStages) =>
      mode === "real"
        ? new LlmStageExecutor({
            database,
            interceptor,
            fetchImpl: async () => sseResponse(['{"stage":"ok","files":[{"path":"app.txt","content":"ok"}]}']),
          })
        : new MockStageExecutor({ failStages }),
    );

    const events: WorkflowEvent[] = [];
    engine.onEvent((event) => events.push(event));

    const started = await engine.start({ projectName: "真实模式", requirement: "验证" });
    const detail = await engine.waitForCompletion(started.run.id, 20_000);

    assert.equal(detail.run.mode, "real");
    assert.equal(detail.run.status, "completed");
    assert.ok(detail.stages.every((stage) => stage.status === "succeeded"));
    assert.ok(events.some((event) => event.type === "stage-stream"));
  });

  it("未绑定角色连续失败两次后升级 manager 接管", async () => {
    const database = createDatabase();
    database.setAiLevel("low");
    const manager = await database.saveEndpoint(endpoint({ model: "manager-model", apiKey: "sk-manager" }));
    database.setRoleBinding("manager", manager.id);

    const interceptor = new ActionInterceptor(database, new ApprovalHub());
    const engine = new WorkflowEngine(database, (mode) =>
      mode === "real"
        ? new LlmStageExecutor({
            database,
            interceptor,
            fetchImpl: async () =>
        sseResponse(['{"keywords":[],"competitor_analysis":[],"summary":"ok","files":[{"path":"app.txt","content":"ok"}]}']),
          })
        : new MockStageExecutor(),
    );

    const started = await engine.start({ projectName: "升级", requirement: "验证" });
    const detail = await engine.waitForCompletion(started.run.id, 20_000);

    assert.equal(detail.run.status, "completed");
    const research = detail.stages.find((stage) => stage.stage === "RESEARCH");
    assert.equal(research?.role, "manager");
    assert.equal(research?.escalated, true);
    assert.equal(research?.attempts, 3);
    const output = research?.output as { _escalation?: { from: string } };
    assert.equal(output._escalation?.from, "researcher");
  });
});




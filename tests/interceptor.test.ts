import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";
import { ActionInterceptor } from "../src/main/action-interceptor";
import { ApprovalHub } from "../src/main/approval-hub";
import { findDangerousPattern, resolveCommand, tokenizeCommand } from "../src/main/command-runner";
import { AppDatabase } from "../src/main/database";
import {
  buildProviderRequest,
  createSseParser,
  extractDelta,
  extractFullText,
  redactSecret,
  streamChat,
} from "../src/main/llm-client";
import type { SecretCipher } from "../src/main/secret-cipher";
import { parseAgentActions } from "../src/shared/actions";
import { extractJsonCandidates, parseJsonLoose, parseJsonObjectLoose } from "../src/shared/json-repair";
import { validateApiEndpointInput } from "../src/shared/validation";
import type { ApiEndpointInput, SearchResult } from "../src/shared/types";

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

afterEach(() => {
  while (databases.length > 0) databases.pop()?.close();
});

describe("JSON 修复", () => {
  it("剥离 markdown 围栏后解析", () => {
    const text = '好的，结果如下：\n```json\n{"keywords":["a","b"]}\n```\n以上。';
    assert.deepEqual(parseJsonLoose(text), { keywords: ["a", "b"] });
  });

  it("从夹带解释文字中提取对象", () => {
    const text = '前置说明 {"summary":"结论","score":92} 后置说明';
    assert.deepEqual(parseJsonObjectLoose(text), { summary: "结论", score: 92 });
  });

  it("括号提取忽略字符串内的括号", () => {
    const candidates = extractJsonCandidates('{"text":"含有 } 与 { 的字符串"}');
    assert.equal(candidates.length, 1);
    assert.deepEqual(JSON.parse(candidates[0]!), { text: "含有 } 与 { 的字符串" });
  });

  it("无法解析时抛出明确错误", () => {
    assert.throws(() => parseJsonLoose("这里完全没有 JSON"), /无法解析为 JSON/);
    assert.equal(parseJsonObjectLoose("[1,2,3]"), null);
  });
});

describe("动作标签解析", () => {
  it("识别文档定义的 execute_local 标签", () => {
    const actions = parseAgentActions('{"action":"execute_local","tool":"postman","command":"newman run ./collection.json"}');
    assert.deepEqual(actions, [
      { action: "execute_local", tool: "postman", command: "newman run ./collection.json" },
    ]);
  });

  it("从代码块与解释文字中提取多个动作并去重", () => {
    const text = [
      "我先搜索：",
      "```json",
      '{"action":"search","query":"竞品 对比"}',
      "```",
      "再抓取：",
      '{"action":"fetch_page","url":"https://example.com"}',
      "重复一次：",
      '{"action":"search","query":"竞品 对比"}',
    ].join("\n");
    const actions = parseAgentActions(text);
    assert.equal(actions.length, 2);
    assert.equal(actions[0]?.action, "search");
    assert.equal(actions[1]?.action, "fetch_page");
  });

  it("忽略缺少字段或未知动作", () => {
    assert.deepEqual(parseAgentActions('{"action":"execute_local","tool":"python"}'), []);
    assert.deepEqual(parseAgentActions('{"action":"delete_all"}'), []);
    assert.deepEqual(parseAgentActions(""), []);
  });
});

describe("LLM 流式解析", () => {
  it("SSE 解析器按事件切分并保留 data 内容", () => {
    const parser = createSseParser();
    assert.deepEqual(parser.push('data: {"a":1}\n\n'), ['{"a":1}']);
    assert.deepEqual(parser.push("data: {\"b\":2}\n\ndata: [DONE]\n\n"), ['{"b":2}', "[DONE]"]);
  });

  it("SSE 解析器处理被拆分的半个事件", () => {
    const parser = createSseParser();
    assert.deepEqual(parser.push('data: {"a"'), []);
    assert.deepEqual(parser.push(':1}\n\n'), ['{"a":1}']);
  });

  it("按服务商提取增量文本与推理内容", () => {
    assert.deepEqual(
      extractDelta("openai", { choices: [{ delta: { content: "你", reasoning_content: "想" } }] }),
      { text: "你", reasoning: "想" },
    );
    assert.deepEqual(
      extractDelta("anthropic", { type: "content_block_delta", delta: { type: "text_delta", text: "好" } }),
      { text: "好", reasoning: "" },
    );
    assert.deepEqual(
      extractDelta("anthropic", { type: "content_block_delta", delta: { type: "thinking_delta", thinking: "推理" } }),
      { text: "", reasoning: "推理" },
    );
    assert.deepEqual(
      extractDelta("gemini", { candidates: [{ content: { parts: [{ text: "甲" }, { text: "乙", thought: true }] } }] }),
      { text: "甲", reasoning: "乙" },
    );
  });

  it("非流式响应可兜底提取", () => {
    assert.equal(extractFullText("openai", { choices: [{ message: { content: "完整内容" } }] }).text, "完整内容");
    assert.equal(extractFullText("anthropic", { content: [{ type: "text", text: "A" }] }).text, "A");
  });

  it("按服务商构造正确的请求地址与请求头", () => {
    const openai = buildProviderRequest({
      endpoint: { provider: "openai", baseUrl: "https://api.openai.com/v1", model: "gpt-4o" },
      apiKey: "sk-1",
      messages: [{ role: "user", content: "hi" }],
    });
    assert.equal(openai.url, "https://api.openai.com/v1/chat/completions");
    assert.equal(openai.headers.Authorization, "Bearer sk-1");

    const anthropic = buildProviderRequest({
      endpoint: { provider: "anthropic", baseUrl: "https://api.anthropic.com", model: "claude" },
      apiKey: "sk-2",
      messages: [{ role: "system", content: "sys" }, { role: "user", content: "hi" }],
    });
    assert.equal(anthropic.url, "https://api.anthropic.com/v1/messages");
    assert.equal(anthropic.headers["x-api-key"], "sk-2");
    assert.match(anthropic.body, /"system":"sys"/);

    const gemini = buildProviderRequest({
      endpoint: { provider: "gemini", baseUrl: "https://generativelanguage.googleapis.com", model: "gemini-2.0" },
      apiKey: "sk-3",
      messages: [{ role: "user", content: "hi" }],
    });
    assert.match(gemini.url, /streamGenerateContent/);
    assert.match(gemini.url, /key=sk-3/);
  });

  it("流式调用逐段回调并在完成后汇总", async () => {
    const chunks = [
      'data: {"choices":[{"delta":{"content":"你"}}]}\n\n',
      'data: {"choices":[{"delta":{"content":"好"}}]}\n\n',
      "data: [DONE]\n\n",
    ];
    const encoder = new TextEncoder();
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
        controller.close();
      },
    });
    const deltas: string[] = [];
    const result = await streamChat(
      {
        endpoint: { provider: "openai", baseUrl: "https://example.com/v1", model: "m" },
        apiKey: "sk-secret",
        messages: [{ role: "user", content: "hi" }],
        onDelta: (delta) => deltas.push(delta.text),
      },
      {
        fetchImpl: async () =>
          new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } }),
      },
    );

    assert.equal(result.ok, true);
    assert.equal(result.text, "你好");
    assert.deepEqual(deltas, ["你", "好"]);
  });

  it("HTTP 错误会脱敏密钥", async () => {
    const result = await streamChat(
      {
        endpoint: { provider: "openai", baseUrl: "https://example.com/v1", model: "m" },
        apiKey: "sk-secret",
        messages: [{ role: "user", content: "hi" }],
      },
      {
        fetchImpl: async () => new Response("invalid key sk-secret", { status: 401 }),
      },
    );
    assert.equal(result.ok, false);
    assert.ok(!result.error?.includes("sk-secret"));
    assert.equal(redactSecret("a sk-secret b", "sk-secret"), "a [已隐藏] b");
  });
});

describe("命令执行拦截", () => {
  it("解析带引号的命令行", () => {
    assert.deepEqual(tokenizeCommand('python -c "print(1+1)"'), {
      executable: "python",
      args: ["-c", "print(1+1)"],
    });
    assert.equal(tokenizeCommand('python -c "未闭合'), null);
    assert.equal(tokenizeCommand("   "), null);
  });

  it("拒绝危险命令", () => {
    assert.match(findDangerousPattern("rm -rf /") ?? "", /rm/);
    assert.match(findDangerousPattern("del /f /s /q C:\\data") ?? "", /del/);
    assert.match(findDangerousPattern("format c:") ?? "", /格式化/);
    assert.match(findDangerousPattern("Remove-Item C:\\x -Recurse -Force") ?? "", /PowerShell/);
    assert.equal(findDangerousPattern("python -c print(1)"), null);
  });

  it("优先使用工具绑定路径，否则在 PATH 中解析", () => {
    const tokens = tokenizeCommand("python -V");
    assert.ok(tokens);
    const fromTool = resolveCommand(tokens, "C:\\Python\\python.exe", "python");
    assert.equal(fromTool?.source, "tool");
    assert.equal(fromTool?.executable, "C:\\Python\\python.exe");

    const fromPath = resolveCommand(tokens, null, "python");
    assert.equal(fromPath?.source, "path");
    assert.match(fromPath?.executable ?? "", /python/i);

    const missing = resolveCommand(tokenizeCommand("definitely-not-a-real-binary-xyz")!, null, "x");
    assert.equal(missing, null);
  });
});

describe("动作拦截器", () => {
  async function prepare(options: { autoApprove?: boolean } = {}) {
    const database = createDatabase();
    database.replaceTools([
      {
        id: "python",
        name: "Python",
        path: process.execPath,
        type: "cli",
        autoApprove: false,
        category: "代码 IDE",
        detected: true,
      },
    ]);
    // 重新扫描会保留用户原有的自动执行设置，因此这里显式设置
    database.setToolAutoApprove("python", options.autoApprove ?? false);
    const approvals = new ApprovalHub();
    const interceptor = new ActionInterceptor(database, approvals);
    return { database, approvals, interceptor };
  }

  it("危险命令直接拦截，不进入审批", async () => {
    const { interceptor, approvals } = await prepare();
    const result = await interceptor.handle(
      { action: "execute_local", tool: "python", command: "rm -rf C:\\data" },
      null,
    );
    assert.equal(result.status, "blocked");
    assert.match(result.message, /危险命令/);
    assert.equal(approvals.list().length, 0);
  });

  it("未检测到的工具被拦截", async () => {
    const { interceptor } = await prepare();
    const result = await interceptor.handle(
      { action: "execute_local", tool: "postman", command: "newman run ./c.json" },
      null,
    );
    assert.equal(result.status, "blocked");
    assert.match(result.message, /未在本地工具链中检测到/);
  });

  it("未开启自动执行时必须等待同意，拒绝后不执行", async () => {
    const { interceptor, approvals } = await prepare();
    const pending = interceptor.handle(
      { action: "execute_local", tool: "python", command: `${process.execPath} -e console.log(1)` },
      null,
    );

    await new Promise((resolve) => setTimeout(resolve, 20));
    const requests = approvals.list();
    assert.equal(requests.length, 1);
    assert.equal(requests[0]?.kind, "execute_local");
    approvals.decide(requests[0]!.id, false);

    const result = await pending;
    assert.equal(result.status, "denied");
  });

  it("同意后真实执行并记录日志", async () => {
    const { interceptor, approvals, database } = await prepare();
    const pending = interceptor.handle(
      { action: "execute_local", tool: "python", command: `${process.execPath} -e console.log(1+1)` },
      null,
    );

    await new Promise((resolve) => setTimeout(resolve, 20));
    const request = approvals.list()[0]!;
    approvals.decide(request.id, true);

    const result = await pending;
    assert.equal(result.status, "executed");
    assert.match(result.output, /2/);
    const logs = database.listToolExecutionLogs();
    assert.equal(logs.length, 1);
    assert.equal(logs[0]?.success, true);
  });

  it("开启自动执行后跳过审批", async () => {
    const { interceptor, approvals } = await prepare({ autoApprove: true });
    const result = await interceptor.handle(
      { action: "execute_local", tool: "python", command: `${process.execPath} -e console.log(42)` },
      null,
    );
    assert.equal(result.status, "executed");
    assert.match(result.output, /42/);
    assert.equal(approvals.list().length, 0);
  });

  it("搜索动作走拦截器并遵守配额", async () => {
    const database = createDatabase();
    // 搜索白名单只有在 LOW 及以上才会自动放行；默认 OFF 档按需确认设计
    database.setAiLevel("low");
    const approvals = new ApprovalHub();
    const fakeResults: SearchResult[] = [{ title: "A", url: "https://example.com", snippet: "s" }];
    const interceptor = new ActionInterceptor(database, approvals, {
      searchDeps: {
        fetchImpl: fetch,
        crawler: async () => fakeResults,
      },
    });
    await database.saveSearchConfig({
      provider: "puppeteer",
      maxResults: 3,
      enabled: true,
    });

    const first = await interceptor.handle({ action: "search", query: "测试" }, null);
    assert.equal(first.status, "executed");
    assert.equal(first.results.length, 1);

    for (let index = 0; index < 7; index += 1) {
      await interceptor.handle({ action: "search", query: `测试${index}` }, null);
    }
    const overflow = await interceptor.handle({ action: "search", query: "超出" }, null);
    assert.equal(overflow.status, "blocked");
    assert.match(overflow.message, /上限/);
  });

  it("抓取动作拒绝内网地址", async () => {
    const { interceptor } = await prepare();
    const result = await interceptor.handle({ action: "fetch_page", url: "http://127.0.0.1:8080" }, null);
    assert.equal(result.status, "blocked");
    assert.match(result.message, /内网|保留地址/);
  });

  it("read_file 只能读取工作区内文件", async () => {
    const database = createDatabase();
    const workspace = mkdtempSync(join(tmpdir(), "aiworkflow-read-"));
    try {
      database.setWorkspacePath(workspace);
      writeFileSync(join(workspace, "notes.md"), "# 工作区笔记", "utf8");
      const interceptor = new ActionInterceptor(database, new ApprovalHub());

      const ok = await interceptor.handle({ action: "read_file", path: "notes.md" }, null);
      assert.equal(ok.status, "executed");
      assert.match(ok.output, /工作区笔记/);

      const traversal = await interceptor.handle({ action: "read_file", path: "../outside.txt" }, null);
      assert.equal(traversal.status, "blocked");
      assert.match(traversal.message, /超出工作区/);

      const secret = await interceptor.handle({ action: "read_file", path: ".env.local" }, null);
      assert.equal(secret.status, "blocked");
      assert.match(secret.message, /敏感/);
    } finally {
      rmSync(workspace, { recursive: true, force: true });
    }
  });
});


  it("write_file / edit_file 直接改工作区文件并记录", async () => {
    const database = createDatabase();
    const workspace = mkdtempSync(join(tmpdir(), "aiworkflow-write-"));
    try {
      database.setWorkspacePath(workspace);
      const interceptor = new ActionInterceptor(database, new ApprovalHub());

      const write = await interceptor.handle(
        { action: "write_file", path: "notes.md", content: "# 原始标题\n第一行\n" },
        null,
      );
      assert.equal(write.status, "executed");
      assert.equal(readFileSync(join(workspace, "notes.md"), "utf8"), "# 原始标题\n第一行\n");
      assert.equal(write.file?.path, "notes.md");

      const edit = await interceptor.handle(
        { action: "edit_file", path: "notes.md", oldText: "原始标题", newText: "新标题", replaceAll: false },
        null,
      );
      assert.equal(edit.status, "executed");
      assert.match(readFileSync(join(workspace, "notes.md"), "utf8"), /新标题/);

      const missing = await interceptor.handle(
        { action: "edit_file", path: "notes.md", oldText: "不存在的片段", newText: "x", replaceAll: false },
        null,
      );
      assert.equal(missing.status, "failed");
      assert.match(missing.message, /找不到要替换/);

      const escape = await interceptor.handle(
        { action: "write_file", path: "../escape.md", content: "x" },
        null,
      );
      assert.equal(escape.status, "failed");
    } finally {
      rmSync(workspace, { recursive: true, force: true });
    }
  });

describe("文件动作", () => {
  it("识别 write_file / edit_file", () => {
    const write = parseAgentActions('{"action":"write_file","path":"a.md","content":"# hi"}');
    assert.equal(write[0]?.action, "write_file");
    const edit = parseAgentActions(
      '{"action":"edit_file","path":"a.md","old_text":"a","new_text":"b"}',
    );
    assert.equal(edit[0]?.action, "edit_file");
    assert.equal(edit[0]?.action === "edit_file" ? edit[0].oldText : "", "a");
  });
});

describe("工作区边界", () => {
  it("识别 request_access 动作", () => {
    const actions = parseAgentActions(
      '{"action":"request_access","kind":"workspace","reason":"需要外部数据","path":"D:\\\\data"}',
    );
    assert.equal(actions[0]?.action, "request_access");
    assert.equal(actions[0]?.action === "request_access" ? actions[0].kind : "", "workspace");
  });
});

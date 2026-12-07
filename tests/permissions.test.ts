import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { ActionInterceptor } from "../src/main/action-interceptor";
import { ApprovalHub } from "../src/main/approval-hub";
import { AppDatabase } from "../src/main/database";
import { LlmStageExecutor } from "../src/main/llm-stage-executor";
import type { SecretCipher } from "../src/main/secret-cipher";
import { AI_LEVEL_DEFINITION_MAP, DEFAULT_AI_LEVEL, isAiLevel, modeForAiLevel } from "../src/shared/ai-level";
import { findDangerousPattern, listDangerousPatterns } from "../src/shared/dangerous-patterns";
import {
  BUILTIN_PERMISSION_RULES,
  decidePermission,
  domainOf,
  globToRegExp,
  matchesPattern,
  ruleMatches,
  type PermissionRule,
  type PermissionTarget,
} from "../src/shared/permissions";
import { buildSelfReviewFixPrompt, buildSelfReviewSystemPrompt, parseSelfReview } from "../src/shared/prompts";
import { STAGE_DEFINITION_MAP } from "../src/shared/workflow";
import { validateAiLevel, validatePermissionRuleInput, validatePermissionTarget } from "../src/shared/validation";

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

function rule(overrides: Partial<PermissionRule>): PermissionRule {
  return {
    id: "r1",
    list: "allow",
    kind: "command",
    pattern: "*",
    note: "",
    builtin: false,
    enabled: true,
    createdAt: 0,
    ...overrides,
  };
}

function sseResponse(contents: string[]): Response {
  const encoder = new TextEncoder();
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const content of contents) {
        controller.enqueue(encoder.encode(`data: ${JSON.stringify({ choices: [{ delta: { content } }] })}\n\n`));
      }
      controller.enqueue(encoder.encode("data: [DONE]\n\n"));
      controller.close();
    },
  });
  return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
}

describe("AI 程度", () => {
  it("四档齐全且默认 off", () => {
    assert.deepEqual(Object.keys(AI_LEVEL_DEFINITION_MAP).sort(), ["high", "low", "max", "off"]);
    assert.equal(DEFAULT_AI_LEVEL, "off");
    assert.equal(isAiLevel("max"), true);
    assert.equal(isAiLevel("turbo"), false);
    assert.equal(isAiLevel(1), false);
  });

  it("off 不调用模型且白名单不自动执行", () => {
    const off = AI_LEVEL_DEFINITION_MAP.off;
    assert.equal(off.useModel, false);
    assert.equal(off.autoApproveAllowlist, false);
    assert.equal(off.selfReview, "off");
    assert.equal(modeForAiLevel("off"), "mock");
  });

  it("自审查强度随档位递增", () => {
    assert.equal(AI_LEVEL_DEFINITION_MAP.low.selfReview, "off");
    assert.equal(AI_LEVEL_DEFINITION_MAP.high.selfReview, "record");
    assert.equal(AI_LEVEL_DEFINITION_MAP.max.selfReview, "enforce");
    assert.ok(AI_LEVEL_DEFINITION_MAP.max.selfReviewMaxRetries > 0);
    assert.ok(AI_LEVEL_DEFINITION_MAP.max.maxRounds >= AI_LEVEL_DEFINITION_MAP.low.maxRounds);
  });

  it("非 off 档位都调用真实模型", () => {
    for (const level of ["low", "high", "max"] as const) {
      assert.equal(AI_LEVEL_DEFINITION_MAP[level].useModel, true);
      assert.equal(modeForAiLevel(level), "real");
    }
  });

  it("校验拒绝非法档位", () => {
    assert.equal(validateAiLevel("high"), "high");
    assert.throws(() => validateAiLevel("ultra"), /AI 程度无效/);
    assert.throws(() => validateAiLevel(null), /AI 程度无效/);
  });
});

describe("危险指令黑名单", () => {
  it("命中危险指令并给出原因", () => {
    assert.match(findDangerousPattern("rm -rf /") ?? "", /rm/);
    assert.match(findDangerousPattern("format c:") ?? "", /格式化/);
    assert.equal(findDangerousPattern("git status"), null);
    assert.equal(findDangerousPattern(""), null);
  });

  it("清单可展示且与判定同源", () => {
    const list = listDangerousPatterns();
    assert.ok(list.length >= 10);
    assert.ok(list.every((item) => item.reason.length > 0 && item.source.length > 0));
  });
});

describe("glob 匹配", () => {
  it("只把 * 当通配，其余字符转义", () => {
    assert.equal(globToRegExp("git status").test("git status"), true);
    assert.equal(globToRegExp("git status").test("git statusx"), false);
    assert.equal(globToRegExp("npm run *").test("npm run build"), true);
    assert.equal(globToRegExp("a.b").test("axb"), false, "点号必须被转义");
  });

  it("大小写不敏感且忽略首尾空白", () => {
    assert.equal(matchesPattern("GIT STATUS", "git status"), true);
    assert.equal(matchesPattern("  git status  ", " git status "), true);
    assert.equal(matchesPattern("", "git status"), false);
    assert.equal(matchesPattern("git status", ""), false);
  });
});

describe("权限判定", () => {
  const base: PermissionTarget = { action: "execute_local", tool: "git", command: "git push origin main" };

  it("危险指令优先于一切名单", () => {
    const decision = decidePermission(
      { action: "execute_local", tool: "shell", command: "rm -rf C:\\data" },
      [rule({ list: "allow", pattern: "rm *" })],
      { autoApproveAllowlist: true, dangerousReason: findDangerousPattern("rm -rf C:\\data") },
    );
    assert.equal(decision.decision, "deny");
    assert.equal(decision.source, "dangerous");
  });

  it("黑名单优先于需确认与白名单", () => {
    const decision = decidePermission(base, [
      rule({ id: "a", list: "allow", pattern: "git *" }),
      rule({ id: "c", list: "confirm", pattern: "git *" }),
      rule({ id: "d", list: "deny", pattern: "git push*" }),
    ], { autoApproveAllowlist: true });
    assert.equal(decision.decision, "deny");
    assert.equal(decision.rule?.id, "d");
  });

  it("需确认名单优先于白名单", () => {
    const decision = decidePermission(base, [
      rule({ id: "a", list: "allow", pattern: "git *" }),
      rule({ id: "c", list: "confirm", pattern: "git push*" }),
    ], { autoApproveAllowlist: true });
    assert.equal(decision.decision, "confirm");
    assert.equal(decision.rule?.id, "c");
  });

  it("需确认名单在工具开启自动执行时仍然要求确认", () => {
    const decision = decidePermission(base, [rule({ list: "confirm", pattern: "git push*" })], {
      autoApproveAllowlist: true,
      toolAutoApprove: true,
    });
    assert.equal(decision.decision, "confirm");
  });

  it("白名单在 off 档降级为需确认", () => {
    const rules = [rule({ list: "allow", pattern: "git status" })];
    const target: PermissionTarget = { action: "execute_local", tool: "git", command: "git status" };
    assert.equal(decidePermission(target, rules, { autoApproveAllowlist: true }).decision, "allow");
    const off = decidePermission(target, rules, { autoApproveAllowlist: false });
    assert.equal(off.decision, "confirm");
    assert.match(off.reason, /OFF/);
  });

  it("未命中任何名单时本地命令需确认，工具自动执行可放行", () => {
    const target: PermissionTarget = { action: "execute_local", tool: "python", command: "python build.py" };
    assert.equal(decidePermission(target, [], { autoApproveAllowlist: true }).decision, "confirm");
    assert.equal(
      decidePermission(target, [], { autoApproveAllowlist: true, toolAutoApprove: true }).decision,
      "allow",
    );
  });

  it("搜索与抓取默认放行", () => {
    assert.equal(decidePermission({ action: "search", command: "竞品" }, [], { autoApproveAllowlist: true }).decision, "allow");
    assert.equal(
      decidePermission({ action: "fetch_page", domain: "example.com" }, [], { autoApproveAllowlist: true }).decision,
      "allow",
    );
  });

  it("停用的规则不参与判定", () => {
    const decision = decidePermission(base, [rule({ list: "deny", pattern: "git push*", enabled: false })], {
      autoApproveAllowlist: true,
    });
    assert.equal(decision.decision, "confirm");
    assert.equal(decision.rule, null);
  });

  it("按维度取对应字段匹配", () => {
    const target: PermissionTarget = { action: "fetch_page", domain: "example.com", command: "https://example.com/a" };
    assert.equal(ruleMatches(rule({ kind: "domain", pattern: "*.com" }), target), true);
    assert.equal(ruleMatches(rule({ kind: "tool", pattern: "python" }), target), false);
    assert.equal(ruleMatches(rule({ kind: "action", pattern: "fetch_page" }), target), true);
  });

  it("内置名单覆盖只读放行与高危需确认", () => {
    const rules: PermissionRule[] = BUILTIN_PERMISSION_RULES.map((item, index) => ({ ...item, createdAt: index }));
    const options = { autoApproveAllowlist: true } as const;
    assert.equal(
      decidePermission({ action: "execute_local", tool: "git", command: "git status" }, rules, options).decision,
      "allow",
    );
    assert.equal(
      decidePermission({ action: "execute_local", tool: "git", command: "git push origin main" }, rules, options).decision,
      "confirm",
    );
    assert.equal(
      decidePermission({ action: "execute_local", tool: "npm", command: "npm install express" }, rules, options).decision,
      "confirm",
    );
    assert.equal(
      decidePermission({ action: "execute_local", tool: "shell", command: "cat ~/.ssh/id_rsa" }, rules, options).decision,
      "deny",
    );
  });

  it("域名解析", () => {
    assert.equal(domainOf("https://Example.com/a"), "example.com");
    assert.equal(domainOf("not a url"), null);
  });

  it("规则入参校验", () => {
    const parsed = validatePermissionRuleInput({ list: "allow", kind: "command", pattern: "npm run *" });
    assert.equal(parsed.pattern, "npm run *");
    assert.equal(parsed.note, "");
    assert.throws(() => validatePermissionRuleInput({ list: "maybe", kind: "command", pattern: "x" }), /名单类型/);
    assert.throws(() => validatePermissionRuleInput({ list: "allow", kind: "weird", pattern: "x" }), /匹配维度/);
    assert.throws(() => validatePermissionRuleInput({ list: "allow", kind: "command", pattern: "" }), /匹配模式/);
  });

  it("判定目标校验", () => {
    assert.deepEqual(validatePermissionTarget({ action: "search", command: " 竞品 " }), {
      action: "search",
      command: "竞品",
    });
    assert.throws(() => validatePermissionTarget({ action: "delete_all" }), /动作类型无效/);
  });
});

describe("权限名单存储", () => {
  it("首次启动写入内置规则", () => {
    const database = createDatabase();
    const rules = database.listPermissionRules();
    assert.equal(rules.length, BUILTIN_PERMISSION_RULES.length);
    assert.ok(rules.every((item) => item.builtin));
    assert.ok(rules.some((item) => item.list === "allow"));
    assert.ok(rules.some((item) => item.list === "confirm"));
    assert.ok(rules.some((item) => item.list === "deny"));
  });

  it("AI 程度默认 off，可读写", () => {
    const database = createDatabase();
    assert.equal(database.getAiLevel(), "off");
    assert.equal(database.setAiLevel("max"), "max");
    assert.equal(database.getAiLevel(), "max");
    assert.throws(() => database.setAiLevel("nope" as never), /AI 程度无效/);
  });

  it("新增自定义规则并参与判定", () => {
    const database = createDatabase();
    const saved = database.savePermissionRule({ list: "allow", kind: "command", pattern: "npm run build*", note: "构建" });
    assert.equal(saved.builtin, false);
    assert.equal(saved.enabled, true);
    assert.ok(database.listPermissionRules().some((item) => item.id === saved.id));
  });

  it("内置规则只能停用不能删除", () => {
    const database = createDatabase();
    const builtin = database.listPermissionRules().find((item) => item.builtin)!;
    const updated = database.savePermissionRule({
      id: builtin.id,
      list: builtin.list,
      kind: builtin.kind,
      pattern: builtin.pattern,
      enabled: false,
    });
    assert.equal(updated.enabled, false);
    assert.throws(() => database.deletePermissionRule(builtin.id), /内置规则不可删除/);
  });

  it("删除自定义规则，找不到时报错", () => {
    const database = createDatabase();
    const saved = database.savePermissionRule({ list: "deny", kind: "tool", pattern: "python" });
    database.deletePermissionRule(saved.id);
    assert.ok(!database.listPermissionRules().some((item) => item.id === saved.id));
    assert.throws(() => database.deletePermissionRule("不存在"), /规则不存在/);
  });

  it("恢复内置名单会清掉自定义规则并重新启用内置规则", () => {
    const database = createDatabase();
    database.savePermissionRule({ list: "allow", kind: "command", pattern: "my-tool *" });
    const builtin = database.listPermissionRules().find((item) => item.builtin)!;
    database.savePermissionRule({ ...builtin, enabled: false });

    const restored = database.resetPermissionRules();
    assert.equal(restored.length, BUILTIN_PERMISSION_RULES.length);
    assert.ok(restored.every((item) => item.builtin && item.enabled));
  });
});

describe("拦截器接入权限名单", () => {
  async function prepare(level: "off" | "low" = "low") {
    const database = createDatabase();
    database.replaceTools([
      { id: "git", name: "Git", path: process.execPath, type: "cli", autoApprove: false, category: "版本控制", detected: true },
    ]);
    database.setAiLevel(level);
    const approvals = new ApprovalHub();
    const interceptor = new ActionInterceptor(database, approvals);
    return { database, approvals, interceptor };
  }

  it("命中黑名单的命令直接拦截，不进入审批", async () => {
    const { interceptor, approvals } = await prepare();
    const result = await interceptor.handle(
      { action: "execute_local", tool: "git", command: "cat ~/.ssh/id_rsa" },
      null,
    );
    assert.equal(result.status, "blocked");
    assert.match(result.message, /黑名单/);
    assert.equal(approvals.list().length, 0);
  });

  it("命中需确认名单的命令即使工具自动执行也要审批", async () => {
    const { database, interceptor, approvals } = await prepare();
    database.setToolAutoApprove("git", true);
    const pending = interceptor.handle({ action: "execute_local", tool: "git", command: "git push origin main" }, null);
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(approvals.list().length, 1);
    approvals.decide(approvals.list()[0]!.id, false);
    const result = await pending;
    assert.equal(result.status, "denied");
  });

  it("白名单命令在 low 档跳过审批", async () => {
    const { interceptor, approvals } = await prepare("low");
    const decision = interceptor.evaluate({ action: "execute_local", tool: "git", command: "git status" });
    assert.equal(decision.decision, "allow");
    assert.equal(approvals.list().length, 0);
  });

  it("白名单命令在 off 档仍需确认", async () => {
    const { interceptor } = await prepare("off");
    const decision = interceptor.evaluate({ action: "execute_local", tool: "git", command: "git status" });
    assert.equal(decision.decision, "confirm");
  });
});

describe("自审查", () => {
  it("解析 PASS / FAIL / 无法解析", () => {
    assert.deepEqual(parseSelfReview('{"verdict":"PASS","issues":[]}'), { verdict: "PASS", issues: [], fix: "" });
    const failed = parseSelfReview('{"verdict":"FAIL","issues":["缺少 summary","竞品无来源"],"fix":"补齐字段"}');
    assert.equal(failed.verdict, "FAIL");
    assert.deepEqual(failed.issues, ["缺少 summary", "竞品无来源"]);
    assert.equal(failed.fix, "补齐字段");
    assert.equal(parseSelfReview("完全没有 JSON").verdict, "UNKNOWN");
    assert.equal(parseSelfReview('{"verdict":"MAYBE"}').verdict, "UNKNOWN");
  });

  it("自审查提示词包含阶段契约与禁止编造要求", () => {
    const prompt = buildSelfReviewSystemPrompt(STAGE_DEFINITION_MAP.RESEARCH);
    assert.ok(prompt.includes("独立审查员"));
    assert.ok(prompt.includes("市场调研"));
    assert.ok(prompt.includes("编造"));
    assert.ok(prompt.includes("PASS|FAIL"));
  });

  it("修正提示词列出问题清单", () => {
    const prompt = buildSelfReviewFixPrompt(["缺少 summary", "数据无来源"], "补齐字段");
    assert.ok(prompt.includes("1. 缺少 summary"));
    assert.ok(prompt.includes("2. 数据无来源"));
    assert.ok(prompt.includes("补齐字段"));
  });

  async function prepareExecutor(level: "low" | "high" | "max") {
    const database = createDatabase();
    const saved = await database.saveEndpoint({
      provider: "openai",
      baseUrl: "https://api.openai.com/v1",
      apiKey: "sk-test",
      model: "m",
      supportsReasoning: false,
      enabled: true,
    });
    database.setRoleBinding("researcher", saved.id);
    database.setAiLevel(level);
    const interceptor = new ActionInterceptor(database, new ApprovalHub());
    return { database, interceptor, endpointId: saved.id };
  }

  function context() {
    return {
      run: {
        id: "run-1",
        projectName: "演示",
        requirement: "做一个看板",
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
    };
  }

  it("low 档不做自审查，产出里没有 _selfReview", async () => {
    const { database, interceptor } = await prepareExecutor("low");
    let calls = 0;
    const executor = new LlmStageExecutor({
      database,
      interceptor,
      fetchImpl: async () => {
        calls += 1;
        return sseResponse(['{"keywords":[],"competitor_analysis":[],"summary":"ok"}']);
      },
    });
    const result = await executor.execute(context());
    assert.equal(result.ok, true);
    assert.equal(calls, 1);
    assert.equal((result.output as Record<string, unknown>)._selfReview, undefined);
  });

  it("high 档自审查只记录问题，不重做", async () => {
    const { database, interceptor } = await prepareExecutor("high");
    let calls = 0;
    const executor = new LlmStageExecutor({
      database,
      interceptor,
      fetchImpl: async () => {
        calls += 1;
        return calls === 1
          ? sseResponse(['{"keywords":[],"competitor_analysis":[],"summary":"ok"}'])
          : sseResponse(['{"verdict":"FAIL","issues":["竞品无来源"],"fix":"补充来源"}']);
      },
    });
    const result = await executor.execute(context());
    assert.equal(result.ok, true);
    assert.equal(calls, 2, "只应多一次自审查调用");
    const review = (result.output as Record<string, unknown>)._selfReview as {
      verdict: string;
      issues: string[];
      mode: string;
    };
    assert.equal(review.verdict, "FAIL");
    assert.deepEqual(review.issues, ["竞品无来源"]);
    assert.equal(review.mode, "record");
  });

  it("high 档自审查通过时记录 PASS", async () => {
    const { database, interceptor } = await prepareExecutor("high");
    let calls = 0;
    const executor = new LlmStageExecutor({
      database,
      interceptor,
      fetchImpl: async () => {
        calls += 1;
        return calls === 1
          ? sseResponse(['{"keywords":[],"competitor_analysis":[],"summary":"ok"}'])
          : sseResponse(['{"verdict":"PASS","issues":[]}']);
      },
    });
    const result = await executor.execute(context());
    assert.equal(result.ok, true);
    const review = (result.output as Record<string, unknown>)._selfReview as { verdict: string };
    assert.equal(review.verdict, "PASS");
  });

  it("max 档自审查不通过先重做，重做通过则成功", async () => {
    const { database, interceptor } = await prepareExecutor("max");
    let calls = 0;
    const executor = new LlmStageExecutor({
      database,
      interceptor,
      fetchImpl: async () => {
        calls += 1;
        // 1 作者初稿 → 2 审查 FAIL → 3 作者重做 → 4 审查 PASS
        if (calls === 1) return sseResponse(['{"keywords":[],"competitor_analysis":[],"summary":"初稿"}']);
        if (calls === 2) return sseResponse(['{"verdict":"FAIL","issues":["缺少竞品"],"fix":"补充竞品"}']);
        if (calls === 3) return sseResponse(['{"keywords":["a"],"competitor_analysis":[{"name":"A"}],"summary":"重做"}']);
        return sseResponse(['{"verdict":"PASS","issues":[]}']);
      },
    });
    const result = await executor.execute(context());
    assert.equal(result.ok, true);
    assert.equal(calls, 4);
    const output = result.output as Record<string, unknown>;
    assert.equal(output.summary, "重做");
    const review = output._selfReview as { verdict: string; rounds: number; history: unknown[] };
    assert.equal(review.verdict, "PASS");
    assert.equal(review.rounds, 2);
    assert.equal(review.history.length, 2);
  });

  it("max 档重做仍不通过则阶段失败", async () => {
    const { database, interceptor } = await prepareExecutor("max");
    const executor = new LlmStageExecutor({
      database,
      interceptor,
      fetchImpl: async (_url, init) => {
        const body = String(init?.body ?? "");
        // 作者调用产出阶段 JSON，审查调用一律 FAIL
        if (body.includes("独立审查员")) return sseResponse(['{"verdict":"FAIL","issues":["始终不通过"]}']);
        return sseResponse(['{"keywords":[],"competitor_analysis":[],"summary":"ok"}']);
      },
    });
    const result = await executor.execute(context());
    assert.equal(result.ok, false);
    assert.match(result.error ?? "", /自审查未通过/);
  });

  it("自审查调用计入额度台账", async () => {
    const { database, interceptor, endpointId } = await prepareExecutor("high");
    let calls = 0;
    const executor = new LlmStageExecutor({
      database,
      interceptor,
      fetchImpl: async () => {
        calls += 1;
        return calls === 1
          ? sseResponse(['{"keywords":[],"competitor_analysis":[],"summary":"ok"}'])
          : sseResponse(['{"verdict":"PASS","issues":[]}']);
      },
    });
    await executor.execute(context());
    const item = database.getQuotaState().endpoints.find((entry) => entry.endpointId === endpointId);
    assert.equal(item?.callCount, 2, "作者调用与自审查调用都应入账");
  });

  it("自审查调用失败不阻断阶段", async () => {
    const { database, interceptor } = await prepareExecutor("high");
    let calls = 0;
    const executor = new LlmStageExecutor({
      database,
      interceptor,
      fetchImpl: async () => {
        calls += 1;
        if (calls === 1) return sseResponse(['{"keywords":[],"competitor_analysis":[],"summary":"ok"}']);
        return new Response("boom", { status: 500 });
      },
    });
    const result = await executor.execute(context());
    assert.equal(result.ok, true);
    const review = (result.output as Record<string, unknown>)._selfReview as { verdict: string };
    assert.equal(review.verdict, "UNKNOWN");
  });
});

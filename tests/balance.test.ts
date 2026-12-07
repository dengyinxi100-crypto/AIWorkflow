import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { checkProviderBalance } from "../src/main/balance";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

describe("CC Switch 余额检测", () => {
  it("DeepSeek 使用 /user/balance，并过滤空钱包", async () => {
    let requestedUrl = "";
    let authorization = "";
    const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
      requestedUrl = String(input);
      authorization = new Headers(init?.headers).get("authorization") ?? "";
      return jsonResponse({
        is_available: true,
        balance_infos: [
          { currency: "CNY", total_balance: "0.00" },
          { currency: "USD", total_balance: "12.34" },
        ],
      });
    }) as typeof fetch;

    const result = await checkProviderBalance("https://api.deepseek.com/v1", "sk-deepseek", fetchImpl);
    assert.equal(requestedUrl, "https://api.deepseek.com/user/balance");
    assert.equal(authorization, "Bearer sk-deepseek");
    assert.equal(result.success, true);
    assert.equal(result.entries.length, 1);
    assert.equal(result.entries[0]?.unit, "USD");
    assert.equal(result.entries[0]?.remaining, 12.34);
  });

  it("OpenRouter 剩余额度 = total_credits - total_usage", async () => {
    const fetchImpl = (async () =>
      jsonResponse({ data: { total_credits: "100.00", total_usage: "25.50" } })) as typeof fetch;
    const result = await checkProviderBalance("https://openrouter.ai/api/v1", "sk-or", fetchImpl);
    assert.equal(result.success, true);
    assert.equal(result.entries[0]?.remaining, 74.5);
    assert.equal(result.entries[0]?.total, 100);
    assert.equal(result.entries[0]?.used, 25.5);
    assert.equal(result.entries[0]?.unit, "USD");
  });

  it("硅基流动读取 data.totalBalance", async () => {
    const fetchImpl = (async () =>
      jsonResponse({ code: 20000, data: { totalBalance: "3.21" } })) as typeof fetch;
    const result = await checkProviderBalance("https://api.siliconflow.cn/v1", "sk-sf", fetchImpl);
    assert.equal(result.success, true);
    assert.equal(result.entries[0]?.remaining, 3.21);
    assert.equal(result.entries[0]?.unit, "CNY");
  });

  it("只认供应商域名，中转站地址不查询", async () => {
    let called = false;
    const fetchImpl = (async () => {
      called = true;
      return jsonResponse({});
    }) as typeof fetch;
    for (const baseUrl of [
      "https://relay.example.com/api.deepseek.com/v1",
      "https://api.deepseek.com.relay.example.com/v1",
      "https://api.openai.com/v1",
    ]) {
      const result = await checkProviderBalance(baseUrl, "sk-test", fetchImpl);
      assert.equal(result.supported, false, baseUrl);
    }
    assert.equal(called, false, "不支持/中转地址不应发请求");
  });

  it("鉴权失败明确返回错误而不是伪造余额", async () => {
    const fetchImpl = (async () => jsonResponse({ error: "unauthorized" }, 401)) as typeof fetch;
    const result = await checkProviderBalance("https://api.deepseek.com", "bad-key", fetchImpl);
    assert.equal(result.supported, true);
    assert.equal(result.success, false);
    assert.match(result.error ?? "", /鉴权失败/);
    assert.equal(result.entries.length, 0);
  });

  it("智谱使用账户报表接口并读取 availableBalance", async () => {
    let requestedUrl = "";
    let authorization = "";
    const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
      requestedUrl = String(input);
      authorization = new Headers(init?.headers).get("authorization") ?? "";
      return jsonResponse({
        success: true,
        data: { balance: 10, availableBalance: 14.68 },
      });
    }) as typeof fetch;
    const result = await checkProviderBalance("https://open.bigmodel.cn/api/paas/v4", "zhipu-key", fetchImpl);
    assert.equal(requestedUrl, "https://open.bigmodel.cn/api/biz/account/query-customer-account-report");
    assert.equal(authorization, "zhipu-key");
    assert.equal(result.success, true);
    assert.equal(result.entries[0]?.remaining, 14.68);
    assert.equal(result.entries[0]?.unit, "CNY");
  });

  it("支持 CC Switch 格式的自定义 request/extractor（MoMo）", async () => {
    const config = `({
      request: {
        url: "{{baseUrl}}/v1/usage",
        method: "GET",
        headers: { "Authorization": "Bearer {{apiKey}}" }
      },
      extractor: function(response) {
        const remaining = response?.remaining ?? response?.quota?.remaining ?? response?.balance;
        const unit = response?.unit ?? response?.quota?.unit ?? "USD";
        return {
          isValid: response?.is_active ?? response?.isValid ?? true,
          remaining,
          unit
        };
      }
    })`;
    let requestedUrl = "";
    let authorization = "";
    const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
      requestedUrl = String(input);
      authorization = new Headers(init?.headers).get("authorization") ?? "";
      return jsonResponse({ is_active: true, remaining: 88.8, unit: "CNY" });
    }) as typeof fetch;

    const result = await checkProviderBalance(
      "https://momo.example.com",
      "sk-momo",
      fetchImpl,
      config,
      "momo-model",
    );
    assert.equal(requestedUrl, "https://momo.example.com/v1/usage");
    assert.equal(authorization, "Bearer sk-momo");
    assert.equal(result.supported, true);
    assert.equal(result.success, true);
    assert.equal(result.custom, true);
    assert.equal(result.valid, true);
    assert.equal(result.entries[0]?.remaining, 88.8);
    assert.equal(result.entries[0]?.unit, "CNY");
  });

  it("自定义配置语法错误时明确报错", async () => {
    const result = await checkProviderBalance(
      "https://momo.example.com",
      "sk-momo",
      fetch,
      "({ request: { url: ",
    );
    assert.equal(result.supported, true);
    assert.equal(result.success, false);
    assert.equal(result.custom, true);
    assert.match(result.error ?? "", /解析失败/);
  });
});

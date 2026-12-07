import assert from "node:assert/strict";
import { existsSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";
import { testApiConnection } from "../src/main/connection-tester";
import { AppDatabase, fingerprintApiKey } from "../src/main/database";
import type { SecretCipher } from "../src/main/secret-cipher";
import { validateApiEndpointInput, validateSearchConfigInput } from "../src/shared/validation";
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

describe("本地设置数据库", () => {
  it("保存端点但不向读取模型暴露明文密钥", async () => {
    const database = createDatabase();
    const saved = await database.saveEndpoint(endpoint());

    assert.ok(saved.id);
    assert.equal(saved.hasApiKey, true);
    assert.equal("apiKey" in saved, false);
    assert.equal(JSON.stringify(database.listEndpoints()).includes("sk-test-secret"), false);
    assert.equal(await database.resolveEndpointApiKey(endpoint({ id: saved.id })), "sk-test-secret");
  });

  it("更新时留空密钥会保留原密钥", async () => {
    const database = createDatabase();
    const saved = await database.saveEndpoint(endpoint());
    const updated = await database.saveEndpoint(endpoint({ id: saved.id, apiKey: "", model: "gpt-4o" }));

    assert.equal(updated.model, "gpt-4o");
    assert.equal(await database.resolveEndpointApiKey(endpoint({ id: saved.id, apiKey: "" })), "sk-test-secret");
  });

  it("每个端点独立保存密钥并生成不同的指纹", async () => {
    const database = createDatabase();
    const first = await database.saveEndpoint(
      endpoint({ baseUrl: "https://api.moonshot.cn/v1", model: "kimi-k3", apiKey: "sk-kimi-cn" }),
    );
    const second = await database.saveEndpoint(
      endpoint({ baseUrl: "https://api.moonshot.ai/v1", model: "kimi-k3", apiKey: "sk-kimi-intl" }),
    );

    assert.equal(first.keyFingerprint, fingerprintApiKey("sk-kimi-cn"));
    assert.equal(second.keyFingerprint, fingerprintApiKey("sk-kimi-intl"));
    assert.notEqual(first.keyFingerprint, second.keyFingerprint);
    assert.equal(await database.resolveEndpointApiKey(endpoint({ id: first.id, apiKey: "" })), "sk-kimi-cn");
    assert.equal(await database.resolveEndpointApiKey(endpoint({ id: second.id, apiKey: "" })), "sk-kimi-intl");

    // 只改模型、不改密钥时，不能串到另一个端点，也不能清空自己的密钥
    const updated = await database.saveEndpoint(endpoint({ id: first.id, apiKey: "", model: "kimi-k3.1-pro" }));
    assert.equal(updated.keyFingerprint, first.keyFingerprint);
    assert.equal(await database.resolveEndpointApiKey(endpoint({ id: first.id, apiKey: "" })), "sk-kimi-cn");
    assert.equal(await database.resolveEndpointApiKey(endpoint({ id: second.id, apiKey: "" })), "sk-kimi-intl");
  });

  it("数据库重开后密钥与指纹仍在，且仍按端点隔离", async () => {
    const file = join(tmpdir(), `aiworkflow-settings-${Date.now()}-${Math.random().toString(16).slice(2)}.db`);
    const first = new AppDatabase(file, new TestCipher());
    const saved = await first.saveEndpoint(
      endpoint({ baseUrl: "https://api.moonshot.cn/v1", model: "kimi-k3", apiKey: "sk-persist-cn" }),
    );
    first.close();

    const second = new AppDatabase(file, new TestCipher());
    try {
      const listed = second.listEndpoints();
      assert.equal(listed.length, 1);
      assert.equal(listed[0]?.id, saved.id);
      assert.equal(listed[0]?.keyFingerprint, saved.keyFingerprint);
      assert.equal(await second.resolveEndpointApiKey(endpoint({ id: saved.id, apiKey: "" })), "sk-persist-cn");
    } finally {
      second.close();
      for (const path of [file, `${file}-wal`, `${file}-shm`]) {
        if (existsSync(path)) unlinkSync(path);
      }
    }
  });

  it("401 时提示 Kimi 区域与密钥不匹配", async () => {
    const database = createDatabase();
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async () => new Response("unauthorized", { status: 401 });
    try {
      const result = await testApiConnection(
        endpoint({ baseUrl: "https://api.moonshot.cn/v1", model: "kimi-k3", apiKey: "sk-bad" }),
        database,
      );
      assert.equal(result.ok, false);
      assert.match(result.message, /401/);
      assert.match(result.message, /api\.moonshot\.cn/);
      assert.match(result.message, /api\.moonshot\.ai/);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("MiniMax 401 提示新地址而不是套用 Kimi 文案", async () => {
    const database = createDatabase();
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async () => new Response("unauthorized", { status: 401 });
    try {
      const result = await testApiConnection(
        endpoint({ baseUrl: "https://api.minimax.cn/v1", model: "MiniMax-M4", apiKey: "sk-minimax-bad" }),
        database,
      );
      assert.equal(result.ok, false);
      assert.match(result.message, /401/);
      assert.match(result.message, /api\.minimax\.cn/);
      assert.match(result.message, /api\.minimaxi\.chat/);
      assert.ok(!result.message.includes("moonshot"), "MiniMax 的 401 不应出现 Kimi 文案");
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("严格执行最多 10 个端点的限制", async () => {
    const database = createDatabase();
    for (let index = 0; index < 10; index += 1) {
      await database.saveEndpoint(endpoint({ model: `model-${index}` }));
    }
    assert.equal(database.listEndpoints().length, 10);
    await assert.rejects(
      database.saveEndpoint(endpoint({ model: "model-overflow" })),
      /最多只能配置 10 个/,
    );
  });

  it("搜索引擎切换时不会误用其他服务的密钥", async () => {
    const database = createDatabase();
    await database.saveSearchConfig(validateSearchConfigInput({
      provider: "tavily",
      apiKey: "tvly-test",
      maxResults: 5,
      enabled: true,
    }));

    assert.equal(database.getSearchConfig().hasApiKey, true);
    await assert.rejects(
      database.saveSearchConfig(validateSearchConfigInput({
        provider: "bing",
        maxResults: 5,
        enabled: true,
      })),
      /首次配置此搜索引擎时需要填写 API Key/,
    );

    const crawler = await database.saveSearchConfig(validateSearchConfigInput({
      provider: "puppeteer",
      maxResults: 8,
      enabled: true,
    }));
    assert.equal(crawler.hasApiKey, false);
    assert.equal(crawler.maxResults, 8);
  });
});

describe("设置输入校验", () => {
  it("拒绝非 HTTP 地址和无效结果数量", () => {
    assert.throws(() => endpoint({ baseUrl: "file:///C:/secret" }), /仅支持 HTTP 或 HTTPS/);
    assert.throws(
      () => validateSearchConfigInput({ provider: "tavily", maxResults: 0 }),
      /1 到 20/,
    );
  });

  it("规范化地址末尾斜杠并保留配置开关", () => {
    const normalized = endpoint({ baseUrl: "https://api.openai.com/v1/", enabled: false });
    assert.equal(normalized.baseUrl, "https://api.openai.com/v1");
    assert.equal(normalized.enabled, false);
  });

  it("旧 custom 配置按地址自动修正为实际协议", () => {
    const kimi = endpoint({
      provider: "custom",
      baseUrl: "https://api.moonshot.cn/v1",
      model: "kimi-k3",
    });
    assert.equal(kimi.provider, "openai");

    const anthropic = endpoint({
      provider: "custom",
      baseUrl: "https://api.anthropic.com",
      model: "claude-sonnet-4-5",
    });
    assert.equal(anthropic.provider, "anthropic");
  });
});

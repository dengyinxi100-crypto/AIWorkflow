import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, it } from "node:test";
import { importCcSwitch, scanCcSwitch } from "../src/main/cc-switch";
import { AppDatabase } from "../src/main/database";
import type { SecretCipher } from "../src/main/secret-cipher";
import type { ApiEndpointInput } from "../src/shared/types";
import { validateApiEndpointInput } from "../src/shared/validation";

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
const tempDirs: string[] = [];
const previousEnv = process.env.AIWORKFLOW_CCSWITCH_DB;

afterEach(() => {
  while (databases.length > 0) databases.pop()?.close();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
  if (previousEnv === undefined) delete process.env.AIWORKFLOW_CCSWITCH_DB;
  else process.env.AIWORKFLOW_CCSWITCH_DB = previousEnv;
});

function createDatabase(): AppDatabase {
  const database = new AppDatabase(":memory:", new TestCipher());
  databases.push(database);
  return database;
}

function endpoint(overrides: Partial<ApiEndpointInput> = {}): ApiEndpointInput {
  return validateApiEndpointInput({
    provider: "openai",
    baseUrl: "https://api.openai.com/v1",
    apiKey: "",
    model: "gpt-5",
    supportsReasoning: false,
    enabled: true,
    ...overrides,
  });
}

function createCcSwitchDb(): string {
  const dir = mkdtempSync(join(tmpdir(), "cc-switch-test-"));
  tempDirs.push(dir);
  const file = join(dir, "cc-switch.db");
  const db = new DatabaseSync(file);
  db.exec(`
    CREATE TABLE providers (
      id TEXT NOT NULL,
      app_type TEXT NOT NULL,
      name TEXT NOT NULL,
      settings_config TEXT NOT NULL,
      website_url TEXT,
      category TEXT,
      created_at INTEGER,
      sort_index INTEGER,
      notes TEXT,
      icon TEXT,
      icon_color TEXT,
      meta TEXT NOT NULL DEFAULT '{}',
      is_current BOOLEAN NOT NULL DEFAULT 0,
      in_failover_queue BOOLEAN NOT NULL DEFAULT 0,
      PRIMARY KEY (id, app_type)
    );
  `);
  const insert = db.prepare(`
    INSERT INTO providers (id, app_type, name, settings_config, website_url, category, created_at, sort_index, notes)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  insert.run(
    "mini-claude",
    "claude",
    "MiniMax via Claude",
    JSON.stringify({
      env: {
        ANTHROPIC_BASE_URL: "https://api.minimaxi.chat/v1",
        ANTHROPIC_AUTH_TOKEN: "sk-minimax-secret",
      },
    }),
    "https://platform.minimax.cn",
    "third_party",
    1,
    1,
    "旧版 MiniMax 地址",
  );
  insert.run(
    "kimi",
    "kimi",
    "Kimi K3.1",
    JSON.stringify({
      provider: {
        base_url: "https://api.moonshot.cn/v1",
        api_key: "sk-kimi-secret",
      },
    }),
    "https://platform.kimi.com",
    "third_party",
    2,
    2,
    "",
  );
  insert.run(
    "codex-deepseek",
    "codex",
    "DeepSeek Codex",
    JSON.stringify({
      auth: { OPENAI_API_KEY: "sk-deepseek-secret" },
      config: 'model = "deepseek-chat"\n\n[model_providers.deepseek]\nbase_url = "https://api.deepseek.com"\n',
    }),
    "https://platform.deepseek.com",
    "third_party",
    3,
    3,
    "",
  );
  db.close();
  return file;
}

describe("CC Switch 只读导入", () => {
  it("扫描 CC Switch 数据库并归一化地址、推断缺失模型", () => {
    const file = createCcSwitchDb();
    process.env.AIWORKFLOW_CCSWITCH_DB = file;
    const database = createDatabase();

    const scan = scanCcSwitch(database);
    assert.equal(scan.found, true);
    assert.equal(scan.path, file);
    assert.equal(scan.candidates.length, 3);

    const minimax = scan.candidates.find((item) => item.name === "MiniMax via Claude");
    assert.equal(minimax?.baseUrl, "https://api.minimax.cn/v1");
    assert.equal(minimax?.protocol, "anthropic");
    assert.equal(minimax?.hasApiKey, true);
    assert.equal(minimax?.model, "MiniMax-M4");
    assert.equal(minimax?.modelInferred, true);

    const kimi = scan.candidates.find((item) => item.name === "Kimi K3.1");
    assert.equal(kimi?.baseUrl, "https://api.moonshot.cn/v1");
    assert.equal(kimi?.model, "kimi-k3.1-pro");
    assert.equal(kimi?.protocol, "openai");
    assert.equal(kimi?.hasApiKey, true);

    const codex = scan.candidates.find((item) => item.name === "DeepSeek Codex");
    assert.equal(codex?.baseUrl, "https://api.deepseek.com");
    assert.equal(codex?.model, "deepseek-chat");

    // 扫描结果不能泄露密钥明文
    assert.equal(JSON.stringify(scan).includes("sk-minimax-secret"), false);
    assert.equal(JSON.stringify(scan).includes("sk-kimi-secret"), false);
  });

  it("导入后密钥进入本应用独立加密库，重复导入会跳过", async () => {
    const file = createCcSwitchDb();
    process.env.AIWORKFLOW_CCSWITCH_DB = file;
    const database = createDatabase();

    const scan = scanCcSwitch(database);
    const kimi = scan.candidates.find((item) => item.name === "Kimi K3.1");
    const minimax = scan.candidates.find((item) => item.name === "MiniMax via Claude");
    assert.ok(kimi && minimax);

    const first = await importCcSwitch(database, [kimi.id, minimax.id]);
    assert.equal(first.imported.length, 2);
    assert.equal(first.endpoints.length, 2);

    const kimiEndpoint = first.endpoints.find((item) => item.model === "kimi-k3.1-pro");
    const miniEndpoint = first.endpoints.find((item) => item.model === "MiniMax-M4");
    assert.ok(kimiEndpoint && miniEndpoint);
    assert.notEqual(kimiEndpoint.keyFingerprint, miniEndpoint.keyFingerprint);
    assert.equal(
      await database.resolveEndpointApiKey(endpoint({ id: kimiEndpoint.id })),
      "sk-kimi-secret",
    );
    assert.equal(
      await database.resolveEndpointApiKey(endpoint({ id: miniEndpoint.id })),
      "sk-minimax-secret",
    );

    const second = await importCcSwitch(database, [kimi.id, minimax.id]);
    assert.equal(second.imported.length, 0);
    assert.equal(second.skipped.length, 2);
    assert.equal(second.endpoints.length, 2);
  });

  it("数据库缺失时给出可操作的提示", () => {
    const dir = mkdtempSync(join(tmpdir(), "cc-switch-missing-"));
    tempDirs.push(dir);
    process.env.AIWORKFLOW_CCSWITCH_DB = join(dir, "missing.db");
    const database = createDatabase();

    const scan = scanCcSwitch(database);
    assert.equal(scan.found, false);
    assert.match(scan.message, /未找到 CC Switch 数据库/);
    assert.equal(scan.candidates.length, 0);
  });
});

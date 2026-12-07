import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { AppDatabase } from "../src/main/database";
import { normalizeToolPath, scanLocalTools } from "../src/main/local-tool-scanner";
import { parseBing, parseSerper, parseTavily, runSearch } from "../src/main/search-service";
import type { SecretCipher } from "../src/main/secret-cipher";
import { validatePublicHttpUrl, validateSearchQuery } from "../src/shared/validation";

class TestCipher implements SecretCipher {
  async isEncryptionAvailable(): Promise<boolean> { return true; }
  async encrypt(plainText: string): Promise<Buffer> { return Buffer.from(`enc:${plainText}`); }
  async decrypt(encrypted: Buffer): Promise<string> { return encrypted.toString().replace(/^enc:/, ""); }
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

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

describe("搜索结果解析器", () => {
  it("解析 Tavily / Serper / Bing 的不同字段并去重截断", () => {
    assert.deepEqual(
      parseTavily({ results: [{ title: "A", url: "https://a.com", content: " a " }, { title: "dup", url: "https://a.com" }, { junk: 1 }] }, 5),
      [{ title: "A", url: "https://a.com", snippet: "a" }],
    );
    assert.equal(parseSerper({ organic: [{ title: "B", link: "https://b.com", snippet: "s" }] }, 1).length, 1);
    assert.equal(parseSerper({ organic: "bad" }, 3).length, 0);
    assert.equal(parseBing({ webPages: { value: [{ name: "C", url: "https://c.com", snippet: "x" }] } }, 1)[0]?.title, "C");
    assert.equal(parseBing({}, 3).length, 0);
  });
});

describe("搜索服务", () => {
  it("Tavily 使用 Bearer 密钥并返回结构化结果", async () => {
    let captured: RequestInit | undefined;
    const fetchImpl: typeof fetch = async (_url, init) => {
      captured = init;
      return jsonResponse({ results: [{ title: "T", url: "https://t.com", content: "c" }] });
    };
    const result = await runSearch("查询", { provider: "tavily", apiKey: "secret-key", maxResults: 3 }, { fetchImpl });
    assert.equal(result.ok, true);
    assert.equal(result.mode, "api");
    assert.equal(result.results.length, 1);
    assert.equal((captured?.headers as Record<string, string>).Authorization, "Bearer secret-key");
  });

  it("HTTP 错误被转换为失败结果且不泄露密钥", async () => {
    const fetchImpl: typeof fetch = async () => jsonResponse({ error: "secret-key invalid" }, 401);
    const result = await runSearch("查询", { provider: "serper", apiKey: "secret-key", maxResults: 3 }, { fetchImpl });
    assert.equal(result.ok, false);
    assert.equal(result.error?.includes("401"), true);
    assert.equal(JSON.stringify(result).includes("secret-key"), false);
  });

  it("爬虫模式不需要密钥并委托给注入的抓取器", async () => {
    const result = await runSearch("查询", { provider: "puppeteer", apiKey: "", maxResults: 2 }, {
      crawler: async (query) => [{ title: query, url: "https://x.com", snippet: "" }],
    });
    assert.equal(result.ok, true);
    assert.equal(result.mode, "crawler");
    assert.equal(result.provider, "puppeteer");
  });
});

describe("抓取地址安全", () => {
  it("允许公网地址，拒绝本机与内网地址", () => {
    assert.equal(validatePublicHttpUrl("https://example.com/a"), "https://example.com/a");
    for (const url of ["http://localhost/x", "http://127.0.0.1", "http://10.0.0.1", "http://192.168.1.2", "http://172.16.0.1", "http://169.254.169.254/latest", "http://intranet.local"]) {
      assert.throws(() => validatePublicHttpUrl(url), undefined, url);
    }
    assert.throws(() => validateSearchQuery(""), /不能为空/);
  });
});

describe("本地工具扫描器", () => {
  it("展开环境变量、匹配通配目录并从 PATH 找到可执行文件", async () => {
    const found = await scanLocalTools({
      env: {
        PROGRAMFILES: "C:\\Program Files",
        "ProgramFiles(x86)": "C:\\Program Files (x86)",
        LOCALAPPDATA: "C:\\Users\\u\\AppData\\Local",
        PATH: "C:\\Tools;C:\\Windows",
        Path: "",
      } as NodeJS.ProcessEnv,
      exists: (path) => [
        "C:\\Program Files\\JetBrains\\PyCharm 2025.2\\bin\\pycharm64.exe",
        "C:\\Program Files\\nodejs\\node.exe",
        "C:\\Tools\\python.exe",
        "C:\\Tools\\git.exe",
      ].includes(path),
      list: (directory) => directory.endsWith("JetBrains") ? ["PyCharm 2024.1", "PyCharm 2025.2"] : [],
    });
    const ids = found.map((tool) => tool.id).sort();
    assert.deepEqual(ids, ["git", "node", "pycharm", "python"]);
    assert.equal(found.find((tool) => tool.id === "pycharm")?.path, "C:\\Program Files\\JetBrains\\PyCharm 2025.2\\bin\\pycharm64.exe");
    assert.equal(found.find((tool) => tool.id === "python")?.path, "C:\\Tools\\python.exe");
    assert.equal(found.find((tool) => tool.id === "postman"), undefined);
  });
});

describe("工具持久化", () => {
  it("扫描结果替换旧列表但保留自动批准设置", async () => {
    const database = createDatabase();
    const first = database.replaceTools([
      { id: "python", name: "Python", path: "C:\\python.exe", type: "cli", autoApprove: false, category: "运行环境", detected: true },
      { id: "node", name: "Node", path: "C:\\node.exe", type: "cli", autoApprove: false, category: "运行环境", detected: true },
    ]);
    assert.equal(first.length, 2);
    database.setToolAutoApprove("python", true);
    const second = database.replaceTools([
      { id: "python", name: "Python", path: "C:\\python312.exe", type: "cli", autoApprove: false, category: "运行环境", detected: true },
    ]);
    assert.equal(second.length, 1);
    assert.equal(second[0]?.autoApprove, true);
    assert.equal(second[0]?.path, "C:\\python312.exe");
    assert.throws(() => database.setToolAutoApprove("missing", true), /工具不存在/);
    assert.equal(await database.getSearchCredentials(), null);
  });

  it("扫描不到的模板可手动绑定，重新扫描后保留且可清除", () => {
    const database = createDatabase();
    database.setToolManualPath("pycharm", process.execPath);
    const bound = database.listTools().find((tool) => tool.id === "pycharm");
    assert.equal(bound?.path, process.execPath);
    assert.equal(bound?.manual, true);
    assert.equal(bound?.exists, true);

    database.setToolAutoApprove("pycharm", true);
    database.replaceTools([
      { id: "python", name: "Python", path: "C:\\python.exe", type: "cli", autoApprove: false, category: "运行环境", detected: true },
    ]);
    const afterScan = database.listTools().find((tool) => tool.id === "pycharm");
    assert.equal(afterScan?.path, process.execPath);
    assert.equal(afterScan?.autoApprove, true);

    database.setToolManualPath("pycharm", null);
    assert.equal(database.listTools().some((tool) => tool.id === "pycharm"), false);
  });

  it("手动路径优先于扫描路径，清除后回退到自动路径", () => {
    const database = createDatabase();
    database.replaceTools([
      { id: "pycharm", name: "PyCharm", path: "C:\\auto\\pycharm64.exe", type: "gui", autoApprove: false, category: "代码 IDE", detected: true },
    ]);
    database.setToolManualPath("pycharm", process.execPath);
    assert.equal(database.listTools().find((tool) => tool.id === "pycharm")?.path, process.execPath);

    database.setToolManualPath("pycharm", null);
    const fallback = database.listTools().find((tool) => tool.id === "pycharm");
    assert.equal(fallback?.path, "C:\\auto\\pycharm64.exe");
    assert.equal(fallback?.manual, false);
  });

  it("全部关闭自动执行只影响自动批准，不删除工具", () => {
    const database = createDatabase();
    database.replaceTools([
      { id: "python", name: "Python", path: "C:\\python.exe", type: "cli", autoApprove: false, category: "运行环境", detected: true },
    ]);
    database.setToolAutoApprove("python", true);
    database.disableAllToolAutoApprove();
    const tool = database.listTools().find((item) => item.id === "python");
    assert.equal(tool?.autoApprove, false);
    assert.equal(tool?.path, "C:\\python.exe");
  });

  it("拒绝未知工具，并校验手动路径必须是存在的文件", () => {
    const database = createDatabase();
    assert.throws(() => database.setToolManualPath("unknown", process.execPath), /未知的本地工具/);
    assert.equal(normalizeToolPath(process.execPath, () => true), process.execPath);
    assert.throws(() => normalizeToolPath("node.exe", () => true), /绝对路径/);
    assert.throws(() => normalizeToolPath("  ", () => true), /请选择可执行文件/);
    assert.throws(() => normalizeToolPath(`${process.execPath}.missing`, () => false), /不存在或不是文件/);
  });
});

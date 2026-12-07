import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";
import { AppDatabase } from "../src/main/database";
import type { SecretCipher } from "../src/main/secret-cipher";
import { MockStageExecutor } from "../src/main/stage-executor";
import { validateWorkflowStartInput } from "../src/shared/validation";
import { WorkflowEngine } from "../src/main/workflow-engine";
import { writeWorkspaceFiles } from "../src/main/workspace-files";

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

afterEach(() => {
  while (databases.length > 0) databases.pop()?.close();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

function createDatabase(): AppDatabase {
  const database = new AppDatabase(":memory:", new TestCipher());
  databases.push(database);
  return database;
}

function tempDirectory(): string {
  const dir = mkdtempSync(join(tmpdir(), "aiworkflow-workspace-"));
  tempDirs.push(dir);
  return dir;
}

async function prepare(): Promise<{ database: AppDatabase; engine: WorkflowEngine; workspace: string }> {
  const database = createDatabase();
  const endpoint = await database.saveEndpoint({
    provider: "openai",
    baseUrl: "https://api.openai.com/v1",
    apiKey: "sk-test",
    model: "gpt-5",
    supportsReasoning: false,
    enabled: true,
  });
  database.setRoleBinding("manager", endpoint.id);
  const workspace = tempDirectory();
  database.setWorkspacePath(workspace);
  const engine = new WorkflowEngine(database, (_mode, failStages) => new MockStageExecutor({ failStages }));
  return { database, engine, workspace };
}

describe("工作区与阶段文件直接写入", () => {
  it("阶段完成即写入工作区，不再等待文件确认", async () => {
    const { engine, workspace } = await prepare();
    const started = await engine.start(
      validateWorkflowStartInput({ projectName: "工作区测试", requirement: "生成后端文件" }),
    );

    const done = await engine.waitForCompletion(started.run.id, 20_000);
    assert.equal(done.run.status, "completed");
    assert.equal(done.run.review, null);
    assert.ok(done.run.writtenFiles.length > 0, "没有记录直接写入的文件");
    for (const path of done.run.writtenFiles) {
      assert.ok(existsSync(join(workspace, path)), `${path} 没有直接写入工作区`);
    }
  });

  it("直接写入的文件记录在 writtenFiles，后续角色能拿到清单", async () => {
    const { engine, workspace } = await prepare();
    const started = await engine.start(
      validateWorkflowStartInput({ projectName: "增量修改", requirement: "生成文件后继续" }),
    );
    const done = await engine.waitForCompletion(started.run.id, 20_000);
    assert.equal(done.run.status, "completed");
    assert.ok(done.run.writtenFiles.length > 0);
    for (const path of done.run.writtenFiles) {
      assert.ok(existsSync(join(workspace, path)), `${path} 未落盘`);
    }
  });

  it("写入路径不能逃出工作区", () => {
    const workspace = tempDirectory();
    assert.throws(
      () => writeWorkspaceFiles(workspace, [{ path: "../escape.txt", content: "x" }]),
      /超出工作区范围/,
    );
    assert.throws(
      () => writeWorkspaceFiles(workspace, [{ path: "C:\\Windows\\evil.txt", content: "x" }]),
      /相对路径/,
    );
  });
});

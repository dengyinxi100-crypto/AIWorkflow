import assert from "node:assert/strict";
import { join } from "node:path";
import { describe, it } from "node:test";
import {
  APP_REQUIRED_FILES,
  APP_REQUIRED_FILES_DEV,
  appDirCandidates,
  isCompleteAppDir,
  missingAppFiles,
  readAppManifest,
  resolveAppDir,
  SHELL_VERSION,
} from "../src/shell/app-dir";

const MAIN = join("dist-electron", "main", "main.js");
const PRELOAD = join("dist-electron", "preload", "preload.js");
const INDEX = join("dist", "index.html");

/** 构造只认指定文件存在的 exists 桩 */
function existsIn(files: string[]): (path: string) => boolean {
  const set = new Set(files);
  return (path) => set.has(path);
}

describe("驱动壳：外部应用目录解析", () => {
  it("按优先级排列候选目录且去重", () => {
    const candidates = appDirCandidates({
      envDir: "D:/custom/app",
      portableDir: "E:/release",
      execDir: "C:/temp/extract",
      resourcesPath: "C:/temp/extract/resources",
      developmentRoot: "E:/Workbench",
    });

    assert.deepEqual(
      candidates.map((item) => item.source),
      ["env", "portable", "portable", "resources", "development"],
    );
    assert.equal(candidates[0]?.dir, "D:/custom/app");
    assert.equal(candidates[1]?.dir, join("E:/release", "app"));
    assert.equal(candidates[2]?.dir, join("C:/temp/extract", "app"));
  });

  it("便携版目录与 exe 目录相同时只保留一个候选", () => {
    const candidates = appDirCandidates({
      portableDir: "E:/release",
      execDir: "E:/release",
      resourcesPath: "E:/release/resources",
      developmentRoot: "E:/Workbench",
    });
    const portable = candidates.filter((item) => item.dir === join("E:/release", "app"));
    assert.equal(portable.length, 1, "同一目录不应重复出现");
  });

  it("未提供环境变量与便携目录时仍给出 exe 与开发态候选", () => {
    const candidates = appDirCandidates({
      execDir: "C:/app-bin",
      resourcesPath: "C:/app-bin/resources",
      developmentRoot: "E:/Workbench",
    });
    assert.equal(candidates.length, 3);
    assert.equal(candidates[0]?.source, "portable");
    assert.equal(candidates[2]?.source, "development");
  });

  it("空白环境变量不参与候选", () => {
    const candidates = appDirCandidates({
      envDir: "   ",
      execDir: "C:/app-bin",
      resourcesPath: "C:/app-bin/resources",
      developmentRoot: "E:/Workbench",
    });
    assert.ok(!candidates.some((item) => item.source === "env"), "空白环境变量不应成为候选");
  });

  it("必需文件齐全才算完整目录", () => {
    const dir = "E:/release/app";
    assert.equal(
      isCompleteAppDir(dir, existsIn([join(dir, MAIN), join(dir, PRELOAD), join(dir, INDEX)])),
      true,
    );
    assert.equal(isCompleteAppDir(dir, existsIn([join(dir, MAIN), join(dir, PRELOAD)])), false);
  });

  it("开发态不要求 dist/index.html", () => {
    const dir = "E:/Workbench";
    const exists = existsIn([join(dir, MAIN), join(dir, PRELOAD)]);
    assert.equal(isCompleteAppDir(dir, exists), false, "正式态仍应要求前端产物");
    assert.equal(isCompleteAppDir(dir, exists, APP_REQUIRED_FILES_DEV), true);
    assert.deepEqual(APP_REQUIRED_FILES_DEV, [MAIN, PRELOAD]);
  });

  it("缺失清单用于错误提示", () => {
    const dir = "E:/release/app";
    const missing = missingAppFiles(dir, existsIn([join(dir, MAIN)]));
    assert.deepEqual(missing, [PRELOAD, INDEX]);
  });

  it("命中第一个完整目录", () => {
    const candidates = appDirCandidates({
      envDir: "D:/broken",
      execDir: "E:/release",
      resourcesPath: "E:/release/resources",
      developmentRoot: "E:/Workbench",
    });
    const good = join("E:/release", "app");
    const resolved = resolveAppDir(
      candidates,
      existsIn([join(good, MAIN), join(good, PRELOAD), join(good, INDEX)]),
    );
    assert.equal(resolved?.dir, good);
    assert.equal(resolved?.source, "portable");
  });

  it("全部不完整时返回 null", () => {
    const candidates = appDirCandidates({
      execDir: "E:/release",
      resourcesPath: "E:/release/resources",
      developmentRoot: "E:/Workbench",
    });
    assert.equal(resolveAppDir(candidates, () => false), null);
  });

  it("必需文件清单覆盖主进程、预加载与前端入口", () => {
    assert.deepEqual([...APP_REQUIRED_FILES], [MAIN, PRELOAD, INDEX]);
  });
});

describe("驱动壳：应用清单读取", () => {
  it("正常读取名称与版本", () => {
    const manifest = readAppManifest("E:/release/app", () =>
      JSON.stringify({ name: "AIWorkflow", version: "1.2.3" }),
    );
    assert.deepEqual(manifest, { name: "AIWorkflow", version: "1.2.3" });
  });

  it("文件缺失、JSON 损坏或字段类型错误都退化为空信息", () => {
    assert.deepEqual(readAppManifest("E:/x", () => null), { name: null, version: null });
    assert.deepEqual(readAppManifest("E:/x", () => "{不是 JSON"), { name: null, version: null });
    assert.deepEqual(readAppManifest("E:/x", () => "[]"), { name: null, version: null });
    assert.deepEqual(readAppManifest("E:/x", () => JSON.stringify({ name: 1, version: true })), {
      name: null,
      version: null,
    });
  });

  it("读取路径固定为应用目录下的 app.json", () => {
    const seen: string[] = [];
    readAppManifest("E:/release/app", (path) => {
      seen.push(path);
      return null;
    });
    assert.deepEqual(seen, [join("E:/release/app", "app.json")]);
  });
});

describe("驱动壳：自身版本", () => {
  it("驱动版本是独立于应用版本的语义化版本", () => {
    assert.match(SHELL_VERSION, /^\d+\.\d+\.\d+$/);
  });

  it("驱动版本不取自 Electron，避免未打包时显示成 Electron 版本", () => {
    const electronVersion = process.versions.electron ?? "";
    assert.notEqual(SHELL_VERSION, electronVersion);
  });
});

import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, it } from "node:test";
import { fileRoots, isExecutableLike, listLocalDirectory, readLocalFile, resolveLocalPath } from "../src/main/files";

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

function createFixture(): string {
  const dir = mkdtempSync(join(tmpdir(), "aiworkflow-files-"));
  tempDirs.push(dir);
  writeFileSync(join(dir, "note.md"), "\uFEFF# 标题\n正文内容", "utf8");
  writeFileSync(join(dir, "data.bin"), Buffer.from([0, 1, 2, 3, 255, 0, 9]));
  writeFileSync(join(dir, "big.txt"), "x".repeat(600 * 1024), "utf8");
  writeFileSync(
    join(dir, "pixel.png"),
    Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=", "base64"),
  );
  writeFileSync(join(dir, "run.exe"), "MZ");
  mkdirSync(join(dir, "sub"));
  writeFileSync(join(dir, "sub", "inner.txt"), "inner", "utf8");
  return dir;
}

describe("本地文件浏览", () => {
  it("列出目录：文件夹优先、文件带大小与修改时间", () => {
    const dir = createFixture();
    const listing = listLocalDirectory(dir);
    assert.equal(listing.path, dir);
    assert.equal(listing.parent, dirname(dir));
    assert.equal(listing.entries[0]?.kind, "directory");
    assert.equal(listing.entries[0]?.name, "sub");
    const note = listing.entries.find((entry) => entry.name === "note.md");
    assert.equal(note?.kind, "file");
    assert.equal(note?.extension, ".md");
    assert.ok((note?.size ?? 0) > 0);
    assert.ok((note?.modifiedAt ?? 0) > 0);
  });

  it("读取文本会去掉 BOM，二进制、超大文件不加载", () => {
    const dir = createFixture();
    const text = readLocalFile(join(dir, "note.md"));
    assert.equal(text.kind, "text");
    assert.equal(text.text?.startsWith("# 标题"), true);

    const binary = readLocalFile(join(dir, "data.bin"));
    assert.equal(binary.kind, "binary");

    const big = readLocalFile(join(dir, "big.txt"));
    assert.equal(big.kind, "too-large");

    const image = readLocalFile(join(dir, "pixel.png"));
    assert.equal(image.kind, "image");
    assert.match(image.dataUrl ?? "", /^data:image\/png;base64,/);
  });

  it("绝对路径校验拒绝相对路径与不存在的路径", () => {
    const dir = createFixture();
    assert.equal(resolveLocalPath(dir), dir);
    assert.throws(() => resolveLocalPath("relative.txt"), /绝对路径/);
    assert.throws(() => resolveLocalPath(join(dir, "missing.txt")), /不存在/);
    assert.throws(() => resolveLocalPath(""), /不能为空/);
  });

  it("文件夹不能作为文件预览，可执行扩展名会被识别", () => {
    const dir = createFixture();
    assert.throws(() => readLocalFile(join(dir, "sub")), /文件夹不能预览/);
    assert.equal(isExecutableLike(join(dir, "run.exe")), true);
    assert.equal(isExecutableLike(join(dir, "note.md")), false);
  });

  it("返回用户目录与本地盘符快捷入口", () => {
    const info = fileRoots();
    assert.ok(info.home.length > 0);
    assert.ok(info.roots.some((root) => root.label === "用户目录"));
    assert.ok(info.roots.every((root) => root.path.length > 0));
  });
});

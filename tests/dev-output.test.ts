import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { extractNaturalDevOutput, extractNaturalStageOutput } from "../src/shared/dev-output";

describe("前端/后端的自然文件输出", () => {
  it("从 ### 路径 + 代码块提取多个文件", () => {
    const text = [
      "好的，文件如下：",
      "",
      "### index.html",
      "```html",
      "<!doctype html><html><body><h1>我的待办</h1></body></html>",
      "```",
      "",
      "### app.js",
      "```js",
      "console.log('hi');",
      "```",
    ].join("\n");
    const output = extractNaturalDevOutput(text);
    assert.ok(output);
    assert.deepEqual(output.files.map((file) => file.path), ["index.html", "app.js"]);
    assert.match(output.files[0]!.content, /<!doctype html>/);
    assert.match(output.files[1]!.content, /console\.log/);
  });

  it("没有文件名时按语言给默认文件名", () => {
    const text = ["```html", "<html><body>x</body></html>", "```", "", "```css", "body{color:red}", "```"].join("\n");
    const output = extractNaturalDevOutput(text);
    assert.deepEqual(output?.files.map((file) => file.path), ["index.html", "style.css"]);
  });

  it("整段 HTML 文档直接识别", () => {
    const html = "<!doctype html>\n<html><body><p>hi</p></body></html>";
    const output = extractNaturalDevOutput(`这里是页面：\n${html}`);
    assert.equal(output?.files[0]?.path, "index.html");
    assert.match(output?.files[0]?.content ?? "", /<p>hi<\/p>/);
  });

  it("纯 JSON 代码块不当作 data.json", () => {
    assert.equal(extractNaturalDevOutput('```json\n{"files":[]}\n```'), null);
  });

  it("拒绝绝对路径与 .. 路径", () => {
    const text = ["### C:/Windows/evil.html", "```html", "<html>x</html>", "```", "### ../escape.html", "```html", "<html>y</html>", "```"].join("\n");
    assert.equal(extractNaturalDevOutput(text), null);
  });

  it("同名文件自动加序号，避免互相覆盖", () => {
    const text = ["### index.html", "```html", "<html>a</html>", "```", "### index.html", "```html", "<html>b</html>", "```"].join("\n");
    const output = extractNaturalDevOutput(text);
    assert.deepEqual(output?.files.map((file) => file.path), ["index.html", "index-2.html"]);
  });
});

describe("任意阶段的自然产出", () => {
  it("UI 设计稿这类 Markdown 直接接收", () => {
    const output = extractNaturalStageOutput("## 页面结构\n- 顶部：标题与输入框\n- 中间：待办列表，每项右侧删除按钮\n- 底部：清空已完成按钮\n\n## 配色\n主色 #f97316，背景 #11130f，文字 #f5f5f4\n\n## 交互\n输入回车新增，点击删除移除，刷新后从 localStorage 恢复。");
    assert.ok(output);
    assert.match(output.summary, /页面结构/);
    assert.equal(output.files, undefined);
  });

  it("短拒绝不当作产出", () => {
    assert.equal(extractNaturalStageOutput("抱歉，我无法完成"), null);
  });

  it("以 { 开头的坏 JSON 交给修复路径", () => {
    assert.equal(extractNaturalStageOutput('{"a":'), null);
  });

  it("Markdown 里带文件块时提取文件", () => {
    const output = extractNaturalStageOutput("说明\n\n### index.html\n```html\n<html>x</html>\n```");
    assert.equal(output?.files?.[0]?.path, "index.html");
    assert.equal(output?._naturalOutput, true);
  });
});


describe("截断输出", () => {
  it("围栏没关闭时仍然提取 HTML", () => {
    const text = "### index.html\n```html\n<!DOCTYPE html>\n<html lang=\"zh-CN\"><head><title>待办</title></head><body>";
    const output = extractNaturalDevOutput(text);
    assert.equal(output?.files[0]?.path, "index.html");
    assert.match(output?.files[0]?.content ?? "", /<!DOCTYPE html>/);
  });

  it("无文件名且围栏没关闭时按语言命名", () => {
    const text = "```html\n<!DOCTYPE html>\n<html><body><h1>待办清单</h1>";
    const output = extractNaturalDevOutput(text);
    assert.equal(output?.files[0]?.path, "index.html");
  });
});

describe("说明文字里提到文件名", () => {
  it("前面只是提到 index.html，不应跳过没有文件名的代码块", () => {
    const text = "下面是 index.html 的内容：\n```html\n<!DOCTYPE html><html><body><h1>待办</h1></body></html>\n```";
    const output = extractNaturalDevOutput(text);
    assert.equal(output?.files[0]?.path, "index.html");
  });

  it("显式非法路径仍然跳过", () => {
    const text = "### C:/Windows/evil.html\n```html\n<html>x</html>\n```";
    assert.equal(extractNaturalDevOutput(text), null);
  });
});

describe("半截 JSON + 正文", () => {
  it("以 { 开头但 JSON 没闭合的长文本仍然接收为自然产出", () => {
    const text = [
      '{"summary":"页面结构",',
      "## 页面结构",
      "- 顶部：标题与输入框",
      "- 中间：待办列表，每项右侧删除按钮",
      "- 底部：清空已完成按钮",
      "## 配色",
      "主色 #f97316，背景 #11130f",
      "## 交互",
      "输入回车新增，点击删除移除，刷新后从 localStorage 恢复。",
    ].join("\n");
    const output = extractNaturalStageOutput(text);
    assert.ok(output);
    assert.match(output.summary, /页面结构/);
  });
});


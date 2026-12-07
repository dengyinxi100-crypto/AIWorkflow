import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, it } from "node:test";
import { MANUAL_FILE_NAME, manualCandidates } from "../src/main/manual";
import { parseManualMarkdown, slugify } from "../src/shared/manual";

const root = resolve(__dirname, "..");

describe("说明书解析", () => {
  it("解析标题并生成不重复锚点", () => {
    const document = parseManualMarkdown("# 使用说明书\n\n## 快速上手\n\n## 快速上手\n");
    assert.equal(document.title, "使用说明书");
    assert.deepEqual(
      document.outline.map((item) => [item.level, item.text, item.id]),
      [
        [1, "使用说明书", "使用说明书"],
        [2, "快速上手", "快速上手"],
        [2, "快速上手", "快速上手-2"],
      ],
    );
  });

  it("锚点保留中文并折叠符号", () => {
    const taken = new Set<string>();
    assert.equal(slugify("一、快速上手（5 分钟）", taken), "一-快速上手-5-分钟");
    assert.equal(slugify("**加粗** 标题", taken), "加粗-标题");
  });

  it("解析段落、列表、引用、代码块与分割线", () => {
    const document = parseManualMarkdown(
      [
        "第一行",
        "第二行",
        "",
        "- 要点 A",
        "- 要点 B",
        "",
        "1. 第一步",
        "2. 第二步",
        "",
        "> **注意**：必须绑定 manager",
        "> 第二行引用",
        "",
        "```json",
        '{"action":"search","query":"x"}',
        "```",
        "",
        "---",
      ].join("\n"),
    );

    assert.deepEqual(document.blocks[0], { kind: "paragraph", text: "第一行 第二行" });
    assert.deepEqual(document.blocks[1], {
      kind: "list",
      ordered: false,
      items: ["要点 A", "要点 B"],
    });
    assert.deepEqual(document.blocks[2], {
      kind: "list",
      ordered: true,
      items: ["第一步", "第二步"],
    });
    assert.deepEqual(document.blocks[3], {
      kind: "quote",
      lines: ["**注意**：必须绑定 manager", "第二行引用"],
    });
    assert.deepEqual(document.blocks[4], {
      kind: "code",
      language: "json",
      text: '{"action":"search","query":"x"}',
    });
    assert.deepEqual(document.blocks[5], { kind: "divider" });
  });

  it("解析表格并忽略分隔行", () => {
    const document = parseManualMarkdown(
      ["| 导航 | 用途 |", "| --- | --- |", "| 首页 | 发需求 |", "| 工作台 | 四栏视图 |"].join("\n"),
    );
    assert.deepEqual(document.blocks, [
      {
        kind: "table",
        header: ["导航", "用途"],
        rows: [
          ["首页", "发需求"],
          ["工作台", "四栏视图"],
        ],
      },
    ]);
  });

  it("段落不会吞掉后续表格与标题", () => {
    const document = parseManualMarkdown(
      ["说明文字", "| A | B |", "| - | - |", "| 1 | 2 |", "## 下一节"].join("\n"),
    );
    assert.equal(document.blocks[0]?.kind, "paragraph");
    assert.equal(document.blocks[1]?.kind, "table");
    assert.equal(document.blocks[2]?.kind, "heading");
  });

  it("空内容与异常输入不抛错", () => {
    assert.deepEqual(parseManualMarkdown("").blocks, []);
    assert.equal(parseManualMarkdown("").title, "使用说明书");
    const broken = parseManualMarkdown(undefined as unknown as string);
    assert.deepEqual(broken.blocks, []);
  });

  it("未闭合的代码围栏不会丢内容", () => {
    const document = parseManualMarkdown("```bash\nnpm run build");
    assert.deepEqual(document.blocks, [{ kind: "code", language: "bash", text: "npm run build" }]);
  });
});

describe("说明书文件", () => {
  const manualPath = join(root, "docs", MANUAL_FILE_NAME);

  it("工程内存在说明书", () => {
    assert.ok(existsSync(manualPath), `缺少 ${manualPath}`);
  });

  it("候选位置先 app 根目录再 docs", () => {
    assert.deepEqual(manualCandidates("/tmp/app"), [
      join("/tmp/app", MANUAL_FILE_NAME),
      join("/tmp/app", "docs", MANUAL_FILE_NAME),
    ]);
  });

  it("说明书覆盖关键章节", () => {
    const markdown = readFileSync(manualPath, "utf8");
    const document = parseManualMarkdown(markdown);
    const chapters = document.outline.filter((item) => item.level === 2).map((item) => item.text);
    for (const expected of ["目录结构与更新方式", "余额与本地预算", "角色绑定与运行前提", "常见问题"]) {
      assert.ok(
        chapters.some((chapter) => chapter.includes(expected)),
        `说明书缺少章节：${expected}`,
      );
    }
    assert.ok(document.blocks.some((block) => block.kind === "table"), "说明书应包含表格");
  });

  it("说明书写明了额度不拦截调用", () => {
    const markdown = readFileSync(manualPath, "utf8");
    assert.ok(markdown.includes("不会拦截调用"), "说明书必须说明额度不拦截调用");
    assert.ok(markdown.includes("不是供应商账户余额") || markdown.includes("不是**供应商账户余额"));
  });
});
